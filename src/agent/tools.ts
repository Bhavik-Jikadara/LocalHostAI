import { spawn } from 'child_process';
import * as vscode from 'vscode';
import { parseToolArguments } from '../provider/toolCalls';
import type { ToolDefinition } from '../provider/types';
import { isSensitiveFileName } from '../utils/sensitive';
import { unifiedLineDiff } from './lineDiff';
import { resolveWorkspacePath, toWorkspaceRelative } from './paths';

export interface AgentSettings {
  autoApproveEdits: boolean;
  autoApproveCommands: boolean;
  maxSteps: number;
  commandTimeoutMs: number;
}

export function getAgentSettings(): AgentSettings {
  const cfg = vscode.workspace.getConfiguration('localhostAI.agent');
  return {
    autoApproveEdits: cfg.get<boolean>('autoApproveEdits', false),
    autoApproveCommands: cfg.get<boolean>('autoApproveCommands', false),
    maxSteps: Math.min(50, Math.max(1, cfg.get<number>('maxSteps', 20))),
    commandTimeoutMs: Math.min(600000, Math.max(5000, cfg.get<number>('commandTimeoutMs', 120000))),
  };
}

export interface ApprovalRequest {
  kind: 'edit' | 'command';
  /** For edits: unified diff shown in the chat. */
  diff?: string;
  /** For edits: lets the user open the change in VS Code's diff editor. */
  file?: { uri: vscode.Uri; exists: boolean; proposed: string };
  /** For commands: the exact command line. */
  command?: string;
}

export interface ToolRunContext {
  root: vscode.Uri;
  signal: AbortSignal;
  settings: AgentSettings;
  /** Asks the user to approve an edit or command. Resolves false if rejected. */
  approve(request: ApprovalRequest): Promise<boolean>;
}

export interface ToolResult {
  /** Sent back to the model. */
  output: string;
  /** Short line shown on the tool card. */
  summary: string;
  isError?: boolean;
}

const EXCLUDE_GLOB = '**/{node_modules,.git,dist,out,build,.next,.venv,venv,__pycache__,target,release}/**';
const MAX_READ_CHARS = 24000;
const MAX_READ_LINES = 600;
const MAX_OUTPUT_CHARS = 8000;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;

export const AGENT_TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files in the workspace matching a glob pattern (e.g. "src/**/*.ts"). Returns workspace-relative paths.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern relative to the workspace root. Default "**/*".' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text file from the workspace. Optionally read only a line range (1-based, inclusive).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path.' },
          start_line: { type: 'integer', description: 'First line to read (1-based).' },
          end_line: { type: 'integer', description: 'Last line to read (inclusive).' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_text',
      description: 'Search workspace files for text (case-insensitive) or a regular expression. Returns "path:line: text" matches.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text or regular expression to search for.' },
          is_regex: { type: 'boolean', description: 'Treat query as a regular expression.' },
          include: { type: 'string', description: 'Optional glob limiting which files are searched, e.g. "src/**/*.py".' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description:
        'Replace one exact occurrence of old_string with new_string in an existing file. ' +
        'old_string must match the file exactly (including indentation) and be unique; include surrounding lines if needed. ' +
        'The user reviews the change before it is applied.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path.' },
          old_string: { type: 'string', description: 'Exact text to replace.' },
          new_string: { type: 'string', description: 'Replacement text.' },
        },
        required: ['path', 'old_string', 'new_string'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description:
        'Create a new file, or overwrite an existing file with the complete new content. ' +
        'Prefer edit_file for small changes to existing files. The user reviews the change before it is applied.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path.' },
          content: { type: 'string', description: 'The complete file content.' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description:
        "Run a shell command in the workspace root (the user's default shell) and return its exit code and output. " +
        'Use for builds, tests, linters, and git status. The user approves each command before it runs. ' +
        'Do not start long-running servers or watchers.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The command line to run.' },
        },
        required: ['command'],
      },
    },
  },
];

/** One-line description of a tool call for the chat card, e.g. "Read src/app.ts". */
export function describeToolCall(name: string, rawArgs: string): string {
  let args: Record<string, unknown> = {};
  try {
    args = parseToolArguments(rawArgs);
  } catch {
    // Fall through with no details.
  }
  const p = typeof args.path === 'string' ? args.path : '';
  switch (name) {
    case 'list_files':
      return `List files ${typeof args.pattern === 'string' ? args.pattern : '**/*'}`;
    case 'read_file':
      return `Read ${p}${args.start_line ? `:${String(args.start_line)}-${String(args.end_line ?? '')}` : ''}`;
    case 'search_text':
      return `Search for "${String(args.query ?? '')}"`;
    case 'edit_file':
      return `Edit ${p}`;
    case 'write_file':
      return `Write ${p}`;
    case 'run_command':
      return `Run \`${String(args.command ?? '')}\``;
    default:
      return `${name}`;
  }
}

export async function runAgentTool(name: string, rawArgs: string, ctx: ToolRunContext): Promise<ToolResult> {
  let args: Record<string, unknown>;
  try {
    args = parseToolArguments(rawArgs);
  } catch (err) {
    return fail(`Invalid JSON arguments for ${name}: ${message(err)}. Send a JSON object matching the tool schema.`);
  }

  try {
    switch (name) {
      case 'list_files':
        return await listFiles(args, ctx);
      case 'read_file':
        return await readFile(args, ctx);
      case 'search_text':
        return await searchText(args, ctx);
      case 'edit_file':
        return await editFile(args, ctx);
      case 'write_file':
        return await writeFile(args, ctx);
      case 'run_command':
        return await runCommand(args, ctx);
      default:
        return fail(`Unknown tool "${name}". Available tools: ${AGENT_TOOLS.map((t) => t.function.name).join(', ')}.`);
    }
  } catch (err) {
    return fail(message(err));
  }
}

// ---------------------------------------------------------------------------------------------
// Read-only tools (run without approval)

async function listFiles(args: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolResult> {
  const pattern = typeof args.pattern === 'string' && args.pattern.trim() ? args.pattern.trim() : '**/*';
  const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(ctx.root, pattern), EXCLUDE_GLOB, 300);
  const paths = uris.map((u) => toWorkspaceRelative(ctx.root.fsPath, u.fsPath)).sort();
  if (paths.length === 0) {
    return { output: `No files match "${pattern}".`, summary: 'No matches' };
  }
  const more = paths.length >= 300 ? '\n(truncated at 300 files; use a narrower pattern)' : '';
  return { output: paths.join('\n') + more, summary: `${paths.length} file(s)` };
}

async function readFile(args: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolResult> {
  const { uri, rel } = resolveArgPath(args.path, ctx);
  if (isSensitiveFileName(uri.fsPath)) {
    return fail(`Reading ${rel} is blocked because it may contain secrets.`);
  }
  const text = await readText(uri);
  if (text === undefined) {
    return fail(`File not found: ${rel}`);
  }
  const lines = text.split(/\r?\n/);
  const start = clampLine(args.start_line, 1, lines.length);
  let end = clampLine(args.end_line, lines.length, lines.length);
  if (end < start) {
    end = start;
  }
  end = Math.min(end, start + MAX_READ_LINES - 1);
  let body = lines.slice(start - 1, end).join('\n');
  let note = '';
  if (body.length > MAX_READ_CHARS) {
    body = body.slice(0, MAX_READ_CHARS);
    note = '\n[truncated; read a smaller line range]';
  } else if (end < lines.length || start > 1) {
    note = `\n[showing lines ${start}-${end} of ${lines.length}]`;
  }
  return { output: `${rel}:\n${body}${note}`, summary: `${end - start + 1} line(s)` };
}

async function searchText(args: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolResult> {
  const query = typeof args.query === 'string' ? args.query : '';
  if (!query) {
    return fail('query is required.');
  }
  let matcher: RegExp;
  try {
    matcher = args.is_regex
      ? new RegExp(query, 'i')
      : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  } catch (err) {
    return fail(`Invalid regular expression: ${message(err)}`);
  }
  const include = typeof args.include === 'string' && args.include.trim() ? args.include.trim() : '**/*';
  const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(ctx.root, include), EXCLUDE_GLOB, 3000);

  const matches: string[] = [];
  for (const uri of uris) {
    if (ctx.signal.aborted || matches.length >= 100) {
      break;
    }
    if (isSensitiveFileName(uri.fsPath)) {
      continue;
    }
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.size > MAX_SEARCH_FILE_BYTES) {
        continue;
      }
    } catch {
      continue;
    }
    const text = await readText(uri);
    if (!text || text.includes('\u0000')) {
      continue;
    }
    const rel = toWorkspaceRelative(ctx.root.fsPath, uri.fsPath);
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length && matches.length < 100; i++) {
      if (matcher.test(lines[i])) {
        matches.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
      }
    }
  }
  if (matches.length === 0) {
    return { output: `No matches for "${query}".`, summary: 'No matches' };
  }
  const more = matches.length >= 100 ? '\n(truncated at 100 matches)' : '';
  return { output: matches.join('\n') + more, summary: `${matches.length} match(es)` };
}

// ---------------------------------------------------------------------------------------------
// Tools that change things (require approval unless auto-approved)

async function editFile(args: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolResult> {
  const { uri, rel } = resolveArgPath(args.path, ctx);
  const oldString = typeof args.old_string === 'string' ? args.old_string : '';
  const newString = typeof args.new_string === 'string' ? args.new_string : '';
  if (!oldString) {
    return fail('old_string is required. To create a file use write_file.');
  }
  const original = await readText(uri);
  if (original === undefined) {
    return fail(`File not found: ${rel}. Use write_file to create it.`);
  }

  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const normalize = (s: string): string => s.replace(/\r?\n/g, eol);
  const target = normalize(oldString);
  const occurrences = original.split(target).length - 1;
  if (occurrences === 0) {
    return fail(
      `old_string was not found in ${rel}. Read the file again and copy the exact text, including indentation.`
    );
  }
  if (occurrences > 1) {
    return fail(`old_string matches ${occurrences} places in ${rel}. Include more surrounding lines so it is unique.`);
  }
  const index = original.indexOf(target);
  const proposed = original.slice(0, index) + normalize(newString) + original.slice(index + target.length);
  return applyFileChange(uri, rel, original, proposed, ctx);
}

async function writeFile(args: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolResult> {
  const { uri, rel } = resolveArgPath(args.path, ctx);
  if (typeof args.content !== 'string') {
    return fail('content is required.');
  }
  const original = await readText(uri);
  return applyFileChange(uri, rel, original, args.content, ctx);
}

async function applyFileChange(
  uri: vscode.Uri,
  rel: string,
  original: string | undefined,
  proposed: string,
  ctx: ToolRunContext
): Promise<ToolResult> {
  if (original === proposed) {
    return { output: `${rel} already has this content; nothing changed.`, summary: 'No changes' };
  }
  const exists = original !== undefined;
  const diff = unifiedLineDiff(original ?? '', proposed);

  if (!ctx.settings.autoApproveEdits) {
    const approved = await ctx.approve({ kind: 'edit', diff, file: { uri, exists, proposed } });
    if (!approved) {
      return {
        output: `The user rejected the change to ${rel}. Ask what they would like instead, or try a different approach.`,
        summary: 'Rejected',
        isError: true,
      };
    }
  }

  const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (open) {
    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, new vscode.Range(0, 0, open.lineCount, 0), proposed);
    if (!(await vscode.workspace.applyEdit(edit))) {
      return fail(`Could not apply the edit to ${rel}.`);
    }
    await open.save();
  } else {
    await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(proposed));
  }

  const added = diff.split('\n').filter((l) => l.startsWith('+')).length;
  const removed = diff.split('\n').filter((l) => l.startsWith('-')).length;
  return {
    output: `${exists ? 'Updated' : 'Created'} ${rel} (+${added} -${removed} lines).`,
    summary: `${exists ? 'Updated' : 'Created'} (+${added} -${removed})`,
  };
}

async function runCommand(args: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolResult> {
  const command = typeof args.command === 'string' ? args.command.trim() : '';
  if (!command) {
    return fail('command is required.');
  }
  if (!ctx.settings.autoApproveCommands) {
    const approved = await ctx.approve({ kind: 'command', command });
    if (!approved) {
      return {
        output: 'The user declined to run this command. Do not retry it; continue without it or ask the user.',
        summary: 'Declined',
        isError: true,
      };
    }
  }

  const result = await execShell(command, ctx.root.fsPath, ctx.settings.commandTimeoutMs, ctx.signal);
  const output = truncateMiddle(result.output.trim(), MAX_OUTPUT_CHARS) || '(no output)';
  const status = result.timedOut
    ? `timed out after ${Math.round(ctx.settings.commandTimeoutMs / 1000)}s`
    : `exit code ${result.code ?? 'unknown'}`;
  return {
    output: `$ ${command}\n[${status}]\n${output}`,
    summary: status,
    isError: result.timedOut || result.code !== 0,
  };
}

function execShell(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal
): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const shell = vscode.env.shell || true;
    const child = spawn(command, { cwd, shell, windowsHide: true, env: process.env });
    let output = '';
    let timedOut = false;
    const append = (chunk: Buffer): void => {
      output += chunk.toString('utf8');
      if (output.length > MAX_OUTPUT_CHARS * 4) {
        output = output.slice(-MAX_OUTPUT_CHARS * 2);
      }
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);

    const kill = (): void => {
      child.kill();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    signal.addEventListener('abort', kill, { once: true });

    const finish = (code: number | null): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', kill);
      resolve({ code, output, timedOut });
    };
    child.on('error', (err) => {
      output += `\n${err.message}`;
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}

// ---------------------------------------------------------------------------------------------
// Helpers

function resolveArgPath(value: unknown, ctx: ToolRunContext): { uri: vscode.Uri; rel: string } {
  const absolute = resolveWorkspacePath(ctx.root.fsPath, typeof value === 'string' ? value : '');
  return { uri: vscode.Uri.file(absolute), rel: toWorkspaceRelative(ctx.root.fsPath, absolute) };
}

/** Reads a file, preferring unsaved editor contents. Returns undefined if it does not exist. */
async function readText(uri: vscode.Uri): Promise<string | undefined> {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (open) {
    return open.getText();
  }
  try {
    const bytes = await vscode.workspace.fs.readFile(uri);
    return new TextDecoder('utf-8').decode(bytes);
  } catch {
    return undefined;
  }
}

function clampLine(value: unknown, fallback: number, max: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.min(Math.max(1, Math.floor(n)), Math.max(1, max));
}

function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n... [${text.length - max} characters omitted] ...\n${text.slice(-half)}`;
}

function fail(output: string): ToolResult {
  return { output: `Error: ${output}`, summary: output.length > 80 ? `${output.slice(0, 77)}...` : output, isError: true };
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
