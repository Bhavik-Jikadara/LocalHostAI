import { spawn, type ChildProcess } from 'child_process';
import { StringDecoder } from 'string_decoder';
import type { Logger } from '../utils/logger';
import {
  JsonLineBuffer,
  MCP_PROTOCOL_VERSION,
  parseSseMessages,
  type McpServerConfig,
  type McpToolInfo,
} from './mcpProtocol';

/**
 * A minimal MCP client: stdio (a local program speaking newline-delimited JSON-RPC) or
 * streamable HTTP. Supports initialize, tools/list and tools/call, with timeouts and cancellation.
 * Must not import `vscode` (unit tested against a fake server).
 */

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
  method?: string;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class McpError extends Error {
  constructor(message: string, public readonly code?: number) {
    super(message);
    this.name = 'McpError';
  }
}

export class McpClient {
  private child: ChildProcess | undefined;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private sessionId: string | undefined;
  private closed = false;
  /** Server name and version from initialize. */
  public serverInfo: { name?: string; version?: string } = {};

  constructor(
    public readonly config: McpServerConfig,
    private readonly logger: Logger,
    private readonly options: { clientVersion: string; cwd?: string; onExit?: (reason: string) => void } = {
      clientVersion: '0.0.0',
    }
  ) {}

  /** Connects and runs the initialize handshake. */
  public async start(timeoutMs = 30000): Promise<void> {
    if (this.config.type === 'stdio') {
      this.spawnProcess();
    }
    const result = (await this.request(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'LocalHost AI', version: this.options.clientVersion },
      },
      { timeoutMs }
    )) as { serverInfo?: { name?: string; version?: string } } | undefined;
    this.serverInfo = result?.serverInfo ?? {};
    await this.notify('notifications/initialized', {});
  }

  /** All tools, following pagination. */
  public async listTools(timeoutMs = 30000): Promise<McpToolInfo[]> {
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const result = (await this.request('tools/list', cursor ? { cursor } : {}, { timeoutMs })) as
        | { tools?: unknown[]; nextCursor?: string }
        | undefined;
      for (const t of result?.tools ?? []) {
        const tool = t as { name?: unknown; description?: unknown; inputSchema?: unknown };
        if (typeof tool.name === 'string' && tool.name) {
          tools.push({
            name: tool.name,
            description: typeof tool.description === 'string' ? tool.description : undefined,
            inputSchema:
              tool.inputSchema && typeof tool.inputSchema === 'object'
                ? (tool.inputSchema as Record<string, unknown>)
                : undefined,
          });
        }
      }
      cursor = result?.nextCursor;
      if (!cursor) {
        break;
      }
    }
    return tools;
  }

  public callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal, timeoutMs = 120000): Promise<unknown> {
    return this.request('tools/call', { name, arguments: args }, { signal, timeoutMs });
  }

  public close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new McpError('The MCP server connection was closed.'));
    }
    this.pending.clear();
    if (this.child && this.child.exitCode === null) {
      this.child.stdin?.end();
      const child = this.child;
      setTimeout(() => {
        if (child.exitCode === null) {
          child.kill();
        }
      }, 1000);
    }
    if (this.config.type === 'http' && this.sessionId) {
      void fetch(this.config.url, { method: 'DELETE', headers: this.httpHeaders() }).catch(() => undefined);
    }
  }

  public get isClosed(): boolean {
    return this.closed;
  }

  // -------------------------------------------------------------------------------------------

  private spawnProcess(): void {
    if (this.config.type !== 'stdio') {
      return;
    }
    const { command, args, env, cwd } = this.config;
    const isWindows = process.platform === 'win32';
    // On Windows, "npx", "uvx" and friends are .cmd scripts, which need a shell.
    const quoted = isWindows ? args.map((a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a)) : args;
    const program = isWindows && /\s/.test(command) && !/^".*"$/.test(command) ? `"${command}"` : command;
    const child = spawn(program, quoted, {
      cwd: cwd ?? this.options.cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: isWindows,
      windowsHide: true,
    });
    this.child = child;
    const lines = new JsonLineBuffer();
    const out = new StringDecoder('utf8');
    child.stdout?.on('data', (chunk: Buffer) => {
      for (const message of lines.push(out.write(chunk))) {
        this.onMessage(message as JsonRpcResponse);
      }
    });
    const err = new StringDecoder('utf8');
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = err.write(chunk).trim();
      if (text) {
        this.logger.debug(`[mcp:${this.config.name}] ${text.slice(0, 2000)}`);
      }
    });
    const fail = (reason: string): void => {
      if (this.closed) {
        return;
      }
      this.closed = true;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new McpError(reason));
      }
      this.pending.clear();
      this.options.onExit?.(reason);
    };
    child.on('error', (e) => fail(`Could not start "${command}": ${e.message}`));
    child.on('exit', (code) => fail(`The MCP server "${this.config.name}" exited (code ${code ?? 'unknown'}).`));
  }

  private onMessage(message: JsonRpcResponse): void {
    if (!message || typeof message !== 'object') {
      return;
    }
    if (message.id !== undefined && message.method === undefined) {
      const p = this.pending.get(Number(message.id));
      if (!p) {
        return;
      }
      this.pending.delete(Number(message.id));
      clearTimeout(p.timer);
      if (message.error) {
        p.reject(new McpError(message.error.message || 'MCP error', message.error.code));
      } else {
        p.resolve(message.result);
      }
      return;
    }
    if (message.method && message.id !== undefined) {
      // Server-to-client requests (sampling, roots, ping): reply so the server isn't left waiting.
      const reply =
        message.method === 'ping'
          ? { jsonrpc: '2.0', id: message.id, result: {} }
          : { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `${message.method} is not supported by this client` } };
      void this.write(reply);
    }
  }

  private request(
    method: string,
    params: unknown,
    options: { signal?: AbortSignal; timeoutMs: number }
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new McpError(`The MCP server "${this.config.name}" is not running.`));
    }
    const id = this.nextId++;
    const message = { jsonrpc: '2.0', id, method, params };
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = (): void => {
        if (this.pending.delete(id)) {
          clearTimeout(timer);
          void this.notify('notifications/cancelled', { requestId: id, reason: 'Cancelled by the user' });
          reject(new McpError('Cancelled.'));
        }
      };
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          options.signal?.removeEventListener('abort', onAbort);
          void this.notify('notifications/cancelled', { requestId: id, reason: 'Timed out' });
          reject(new McpError(`${method} timed out after ${Math.round(options.timeoutMs / 1000)}s.`));
        }
      }, options.timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          options.signal?.removeEventListener('abort', onAbort);
          resolve(v);
        },
        reject: (e) => {
          options.signal?.removeEventListener('abort', onAbort);
          reject(e);
        },
        timer,
      });
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener('abort', onAbort, { once: true });
      this.write(message, options.signal).catch((err: unknown) => {
        const p = this.pending.get(id);
        if (p) {
          this.pending.delete(id);
          clearTimeout(p.timer);
          p.reject(err instanceof Error ? err : new McpError(String(err)));
        }
      });
    });
  }

  private notify(method: string, params: unknown): Promise<void> {
    return this.write({ jsonrpc: '2.0', method, params }).catch(() => undefined);
  }

  private async write(message: unknown, signal?: AbortSignal): Promise<void> {
    if (this.config.type === 'stdio') {
      const stdin = this.child?.stdin;
      if (!stdin || stdin.destroyed) {
        throw new McpError(`The MCP server "${this.config.name}" is not running.`);
      }
      stdin.write(`${JSON.stringify(message)}\n`);
      return;
    }
    // Streamable HTTP: each message is a POST; responses come back as JSON or an SSE stream.
    const response = await fetch(this.config.url, {
      method: 'POST',
      headers: this.httpHeaders(),
      body: JSON.stringify(message),
      signal,
    });
    const session = response.headers.get('mcp-session-id');
    if (session) {
      this.sessionId = session;
    }
    if (response.status === 202 || response.status === 204) {
      return;
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new McpError(`${this.config.name} returned HTTP ${response.status}${text ? `: ${text.slice(0, 300)}` : ''}`);
    }
    const type = response.headers.get('content-type') ?? '';
    const body = await response.text();
    const messages = type.includes('text/event-stream') ? parseSseMessages(body) : body.trim() ? [JSON.parse(body)] : [];
    for (const m of messages.flat()) {
      this.onMessage(m as JsonRpcResponse);
    }
  }

  private httpHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
    };
    if (this.config.type === 'http') {
      Object.assign(headers, this.config.headers);
    }
    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId;
    }
    return headers;
  }
}
