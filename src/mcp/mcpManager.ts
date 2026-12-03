import * as vscode from 'vscode';
import type { ApprovalRequest, ToolResult } from '../agent/tools';
import { parseToolArguments } from '../provider/toolCalls';
import type { ToolDefinition } from '../provider/types';
import type { Logger } from '../utils/logger';
import { McpClient } from './mcpClient';
import {
  agentToolName,
  formatToolResult,
  isAutoApproved,
  parseMcpServers,
  type McpServerConfig,
  type McpToolInfo,
} from './mcpProtocol';

/** Most MCP tools offered to the model at once; small local models get confused by more. */
const MAX_TOOLS = 48;
/** How long an agent turn waits for servers that are still starting. */
const START_WAIT_MS = 15000;

type Status = 'stopped' | 'starting' | 'ready' | 'error' | 'disabled';

interface ServerState {
  config: McpServerConfig;
  status: Status;
  error?: string;
  client?: McpClient;
  tools: McpToolInfo[];
  starting?: Promise<void>;
}

/**
 * Runs the MCP servers from `localhostAI.mcp.servers` and offers their tools to the agent.
 * Servers start in the background when configured (only in trusted workspaces); every call asks
 * for approval unless the tool is listed in the server's `autoApprove`.
 */
export class McpManager implements vscode.Disposable {
  private servers = new Map<string, ServerState>();
  /** Agent tool name → server and MCP tool name. */
  private toolIndex = new Map<string, { server: string; tool: string }>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChange = this.onDidChangeEmitter.event;

  constructor(
    private readonly logger: Logger,
    private readonly clientVersion: string
  ) {
    this.disposables.push(
      this.onDidChangeEmitter,
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('localhostAI.mcp')) {
          this.reload();
        }
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.reload()),
      vscode.commands.registerCommand('localhostAI.mcp.showServers', () => this.showServers()),
      vscode.commands.registerCommand('localhostAI.mcp.restartServers', () => this.reload())
    );
    this.reload();
  }

  /** Tool definitions for the agent from every ready server (waits briefly for starting ones). */
  public async agentTools(): Promise<ToolDefinition[]> {
    const starting = [...this.servers.values()].map((s) => s.starting).filter((p): p is Promise<void> => Boolean(p));
    if (starting.length > 0) {
      await Promise.race([Promise.allSettled(starting), new Promise((r) => setTimeout(r, START_WAIT_MS))]);
    }
    const defs: ToolDefinition[] = [];
    this.toolIndex.clear();
    for (const state of this.servers.values()) {
      if (state.status !== 'ready') {
        continue;
      }
      for (const tool of state.tools) {
        if (defs.length >= MAX_TOOLS) {
          this.logger.warn(`MCP: more than ${MAX_TOOLS} tools; the rest are not offered to the agent.`);
          return defs;
        }
        const name = agentToolName(state.config.name, tool.name);
        this.toolIndex.set(name, { server: state.config.name, tool: tool.name });
        defs.push({
          type: 'function',
          function: {
            name,
            description: `[${state.config.name} MCP server] ${(tool.description ?? tool.name).slice(0, 1000)}`,
            parameters: tool.inputSchema ?? { type: 'object', properties: {} },
          },
        });
      }
    }
    return defs;
  }

  /** "server › tool" for an agent tool name, or undefined when it isn't an MCP tool. */
  public describe(agentTool: string): string | undefined {
    const entry = this.toolIndex.get(agentTool);
    return entry ? `${entry.server} › ${entry.tool}` : undefined;
  }

  /**
   * Runs an MCP tool for the agent, asking for approval first unless auto-approved.
   * Returns undefined when `agentTool` is not an MCP tool.
   */
  public async call(
    agentTool: string,
    rawArgs: string,
    ctx: { signal: AbortSignal; approve(request: ApprovalRequest): Promise<boolean>; timeoutMs: number }
  ): Promise<ToolResult | undefined> {
    const entry = this.toolIndex.get(agentTool);
    if (!entry) {
      return undefined;
    }
    const state = this.servers.get(entry.server);
    if (!state?.client || state.status !== 'ready') {
      return { output: `The MCP server "${entry.server}" is not running.`, summary: 'Server not running', isError: true };
    }
    if (!vscode.workspace.isTrusted) {
      return { output: 'MCP tools are disabled in Restricted Mode.', summary: 'Restricted Mode', isError: true };
    }
    let args: Record<string, unknown>;
    try {
      args = parseToolArguments(rawArgs);
    } catch (err) {
      return { output: `Invalid JSON arguments: ${err instanceof Error ? err.message : String(err)}`, summary: 'Invalid arguments', isError: true };
    }
    if (!isAutoApproved(state.config, entry.tool)) {
      const pretty = JSON.stringify(args, null, 2);
      const approved = await ctx.approve({
        kind: 'command',
        command: `${entry.server} › ${entry.tool}`,
        summary: pretty.length > 1500 ? `${pretty.slice(0, 1500)}\n…` : pretty,
      });
      if (!approved) {
        return {
          output: 'The user declined this tool call. Do not retry it; continue without it or ask the user.',
          summary: 'Declined',
          isError: true,
        };
      }
    }
    try {
      const result = await state.client.callTool(entry.tool, args, ctx.signal, ctx.timeoutMs);
      const formatted = formatToolResult(result);
      return {
        output: formatted.text,
        summary: formatted.isError ? 'Tool reported an error' : `${formatted.text.split('\n').length} line(s)`,
        isError: formatted.isError,
      };
    } catch (err) {
      return { output: err instanceof Error ? err.message : String(err), summary: 'Failed', isError: true };
    }
  }

  /** Stops every server and starts the configured ones again. */
  public reload(): void {
    for (const state of this.servers.values()) {
      state.client?.close();
    }
    this.servers.clear();
    this.toolIndex.clear();
    const cfg = vscode.workspace.getConfiguration('localhostAI.mcp');
    const { servers, problems } = parseMcpServers(cfg.get<unknown>('servers', {}));
    for (const p of problems) {
      this.logger.warn(`MCP settings: ${p}`);
    }
    const enabled = cfg.get<boolean>('enabled', true) && vscode.workspace.isTrusted;
    for (const config of servers) {
      const state: ServerState = { config, status: config.disabled || !enabled ? 'disabled' : 'stopped', tools: [] };
      this.servers.set(config.name, state);
      if (state.status === 'stopped') {
        this.start(state);
      }
    }
    this.onDidChangeEmitter.fire();
  }

  private start(state: ServerState): void {
    state.status = 'starting';
    state.error = undefined;
    const client = new McpClient(state.config, this.logger, {
      clientVersion: this.clientVersion,
      cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
      onExit: (reason) => {
        if (this.servers.get(state.config.name) === state) {
          state.status = 'error';
          state.error = reason;
          state.tools = [];
          this.logger.warn(`MCP: ${reason}`);
          this.onDidChangeEmitter.fire();
        }
      },
    });
    state.client = client;
    state.starting = (async () => {
      try {
        // First runs of npx/uvx servers download packages, so allow time.
        await client.start(120000);
        state.tools = await client.listTools();
        state.status = 'ready';
        this.logger.info(
          `MCP: ${state.config.name} ready (${state.tools.length} tool${state.tools.length === 1 ? '' : 's'}${
            client.serverInfo.name ? `, ${client.serverInfo.name} ${client.serverInfo.version ?? ''}`.trimEnd() : ''
          })`
        );
      } catch (err) {
        state.status = 'error';
        state.error = err instanceof Error ? err.message : String(err);
        this.logger.warn(`MCP: ${state.config.name} failed to start: ${state.error}`);
        client.close();
      } finally {
        state.starting = undefined;
        this.onDidChangeEmitter.fire();
      }
    })();
  }

  private async showServers(): Promise<void> {
    type Item = vscode.QuickPickItem & { action?: 'add' | 'restart' | 'log' };
    const icon: Record<Status, string> = {
      ready: '$(pass-filled)',
      starting: '$(loading~spin)',
      error: '$(error)',
      stopped: '$(circle-outline)',
      disabled: '$(circle-slash)',
    };
    const items: Item[] = [...this.servers.values()].map((s) => ({
      label: `${icon[s.status]} ${s.config.name}`,
      description: s.status === 'ready' ? `${s.tools.length} tools` : s.status,
      detail:
        s.status === 'error'
          ? s.error
          : s.status === 'ready'
            ? s.tools.map((t) => t.name).join(', ').slice(0, 300)
            : s.config.type === 'stdio'
              ? `${s.config.command} ${s.config.args.join(' ')}`
              : s.config.url,
    }));
    if (!vscode.workspace.isTrusted && this.servers.size > 0) {
      items.unshift({ label: '$(shield) MCP servers only run in trusted workspaces', description: '' });
    }
    items.push(
      { label: '', kind: vscode.QuickPickItemKind.Separator },
      { label: '$(add) Add or edit servers in settings…', action: 'add' },
      { label: '$(refresh) Restart all servers', action: 'restart' },
      { label: '$(output) Show log', action: 'log' }
    );
    const picked = await vscode.window.showQuickPick(items, {
      title: vscode.l10n.t('LocalHost AI: MCP Servers'),
      placeHolder: this.servers.size === 0 ? 'No MCP servers configured yet' : 'Tools from these servers are offered in Agent mode',
    });
    switch (picked?.action) {
      case 'add':
        await vscode.commands.executeCommand('workbench.action.openSettingsJson', { revealSetting: { key: 'localhostAI.mcp.servers' } });
        break;
      case 'restart':
        this.reload();
        break;
      case 'log':
        await vscode.commands.executeCommand('localhostAI.showOutput');
        break;
    }
  }

  public dispose(): void {
    for (const state of this.servers.values()) {
      state.client?.close();
    }
    this.servers.clear();
    this.disposables.forEach((d) => d.dispose());
  }
}
