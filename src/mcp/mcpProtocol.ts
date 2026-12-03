/**
 * Model Context Protocol (MCP) helpers that don't need VS Code: config validation, tool naming,
 * result formatting, and JSON-RPC framing. Must not import `vscode` (unit tested).
 */

export const MCP_PROTOCOL_VERSION = '2025-06-18';

export type McpServerConfig =
  | {
      name: string;
      type: 'stdio';
      command: string;
      args: string[];
      env: Record<string, string>;
      cwd?: string;
      autoApprove: string[];
      disabled: boolean;
    }
  | {
      name: string;
      type: 'http';
      url: string;
      headers: Record<string, string>;
      autoApprove: string[];
      disabled: boolean;
    };

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

function stringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        out[k] = String(v);
      }
    }
  }
  return out;
}

/**
 * Validates the `localhostAI.mcp.servers` setting (the same shape as VS Code's and Claude's
 * mcp.json "servers": name → { command, args, env } or { url, headers }).
 * Returns the usable servers and a message for each entry that was skipped.
 */
export function parseMcpServers(raw: unknown): { servers: McpServerConfig[]; problems: string[] } {
  const servers: McpServerConfig[] = [];
  const problems: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { servers, problems };
  }
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!SERVER_NAME.test(name)) {
      problems.push(`"${name}": names may use letters, digits, "-" and "_" (up to 32 characters).`);
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      problems.push(`"${name}": expected an object with "command" or "url".`);
      continue;
    }
    const v = value as Record<string, unknown>;
    const autoApprove = Array.isArray(v.autoApprove) ? v.autoApprove.filter((x): x is string => typeof x === 'string') : [];
    const disabled = v.disabled === true;
    if (typeof v.url === 'string' && v.url.trim()) {
      let url: URL;
      try {
        url = new URL(v.url.trim());
      } catch {
        problems.push(`"${name}": "${v.url}" is not a valid URL.`);
        continue;
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        problems.push(`"${name}": only http and https URLs are supported.`);
        continue;
      }
      servers.push({ name, type: 'http', url: url.toString(), headers: stringRecord(v.headers), autoApprove, disabled });
    } else if (typeof v.command === 'string' && v.command.trim()) {
      servers.push({
        name,
        type: 'stdio',
        command: v.command.trim(),
        args: Array.isArray(v.args) ? v.args.map((a) => String(a)) : [],
        env: stringRecord(v.env),
        cwd: typeof v.cwd === 'string' && v.cwd.trim() ? v.cwd.trim() : undefined,
        autoApprove,
        disabled,
      });
    } else {
      problems.push(`"${name}": add "command" (a local program) or "url" (a remote server).`);
    }
  }
  return { servers, problems };
}

/**
 * The name the model sees for a server's tool: `mcp_<server>_<tool>`, limited to the characters
 * and 64-character length OpenAI-style tool names allow.
 */
export function agentToolName(server: string, tool: string): string {
  const clean = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, '_');
  const name = `mcp_${clean(server)}_${clean(tool)}`;
  return name.length <= 64 ? name : `${name.slice(0, 55)}_${shortHash(name)}`;
}

function shortHash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36).slice(0, 8);
}

/** True when the user allowed this tool to run without asking ("*" allows the whole server). */
export function isAutoApproved(config: Pick<McpServerConfig, 'autoApprove'>, tool: string): boolean {
  return config.autoApprove.includes('*') || config.autoApprove.includes(tool);
}

/** Turns a `tools/call` result into text for the model. Images and audio are described, not sent. */
export function formatToolResult(result: unknown, maxChars = 12000): { text: string; isError: boolean } {
  const r = (result ?? {}) as { content?: unknown; structuredContent?: unknown; isError?: unknown };
  const parts: string[] = [];
  if (Array.isArray(r.content)) {
    for (const item of r.content as Array<Record<string, unknown>>) {
      switch (item?.type) {
        case 'text':
          parts.push(String(item.text ?? ''));
          break;
        case 'image':
        case 'audio':
          parts.push(`[${String(item.type)} ${String(item.mimeType ?? '')} omitted]`);
          break;
        case 'resource': {
          const res = (item.resource ?? {}) as Record<string, unknown>;
          parts.push(typeof res.text === 'string' ? `Resource ${String(res.uri ?? '')}:\n${res.text}` : `[resource ${String(res.uri ?? '')}]`);
          break;
        }
        case 'resource_link':
          parts.push(`[resource link ${String(item.uri ?? '')}${item.name ? ` (${String(item.name)})` : ''}]`);
          break;
        default:
          break;
      }
    }
  }
  if (parts.length === 0 && r.structuredContent !== undefined) {
    parts.push(JSON.stringify(r.structuredContent, null, 2));
  }
  let text = parts.join('\n').trim() || '(no output)';
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars)}\n[output truncated]`;
  }
  return { text, isError: r.isError === true };
}

/** Splits newline-delimited JSON-RPC messages from a stdio stream, keeping partial lines. */
export class JsonLineBuffer {
  private buffer = '';

  public push(chunk: string): unknown[] {
    this.buffer += chunk;
    const messages: unknown[] = [];
    let nl = this.buffer.indexOf('\n');
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line) {
        try {
          messages.push(JSON.parse(line));
        } catch {
          // Servers sometimes log to stdout; ignore lines that aren't JSON.
        }
      }
      nl = this.buffer.indexOf('\n');
    }
    if (this.buffer.length > 10_000_000) {
      this.buffer = '';
    }
    return messages;
  }
}

/** Reads JSON-RPC messages from a text/event-stream body (streamable HTTP responses). */
export function parseSseMessages(text: string): unknown[] {
  const out: unknown[] = [];
  for (const event of text.replace(/\r\n/g, '\n').split('\n\n')) {
    const data = event
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n');
    if (data) {
      try {
        out.push(JSON.parse(data));
      } catch {
        // Ignore non-JSON events.
      }
    }
  }
  return out;
}
