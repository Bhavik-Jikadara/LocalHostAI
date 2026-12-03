import { spawn, type ChildProcess } from 'child_process';
import { runInAgentTerminal } from './terminalRunner';
import { reportEvent } from '../usage/usageStats';
import { StringDecoder } from 'string_decoder';
import * as vscode from 'vscode';
import { parseToolArguments } from '../provider/toolCalls';
import type { ToolDefinition } from '../provider/types';
import { isSensitiveFileName } from '../utils/sensitive';
import { unifiedLineDiff } from './lineDiff';
import {
  assertRealPathInside,
  isProtectedWorkspacePath,
  resolveWorkspacePath,
  toWorkspaceRelative,
  unsafeRegexReason,
} from './paths';

export interface AgentSettings {
  autoApproveEdits: boolean;
  autoApproveCommands: boolean;
  maxSteps: number;
  commandTimeoutMs: number;
  /** Run commands in a visible terminal (shell integration) instead of a hidden process. */
  runInTerminal: boolean;
}

export function getAgentSettings(): AgentSettings {
  const cfg = vscode.workspace.getConfiguration('localhostAI.agent');
  return {
    autoApproveEdits: cfg.get<boolean>('autoApproveEdits', false),
    autoApproveCommands: cfg.get<boolean>('autoApproveCommands', false),
    maxSteps: Math.min(50, Math.max(1, cfg.get<number>('maxSteps', 20))),
    commandTimeoutMs: Math.min(600000, Math.max(5000, cfg.get<number>('commandTimeoutMs', 120000))),
    runInTerminal: cfg.get<boolean>('runInTerminal', true),
  };
}

export interface ApprovalRequest {
  kind: 'edit' | 'command';
  /** Plain-language description for approvals without a diff (delete, rename). */
  summary?: string;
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
  /** Called with every file right before the agent changes, creates or deletes it (checkpoints). */
  beforeChange?(uri: vscode.Uri): Promise<void>;
  /** Semantic search over the indexed workspace; undefined when no index is available. */
  searchCodebase?(query: string, signal: AbortSignal): Promise<string | undefined>;
  /** Runs tools that are not built in (MCP); resolves undefined for unknown names. */
  callExternalTool?(name: string, rawArgs: string): Promise<ToolResult | undefined>;
}

export interface ToolResult {
  /** Sent back to the model. */
  output: string;
  /** Short line shown on the tool card. */
  summary: string;
  isError?: boolean;
}

const EXCLUDED_DIRS = ['node_modules', '.git', 'dist', 'out', 'build', '.next', '.venv', 'venv', '__pycache__', 'target', 'release'];
const SEARCH_TIME_LIMIT_MS = 10000;
const SEARCH_BATCH = 16;

/**
 * Exclude glob for findFiles: our build/dependency folders plus the user's files.exclude and
 * search.exclude (passing any exclude to findFiles turns the defaults off, so merge them).
 */
function excludeGlob(root: vscode.Uri): string {
  const patterns = EXCLUDED_DIRS.map((d) => `**/${d}/**`);
  for (const section of ['files.exclude', 'search.exclude']) {
    const map = vscode.workspace.getConfiguration(undefined, root).get<Record<string, unknown>>(section) ?? {};
    for (const [glob, on] of Object.entries(map)) {
      if (on === true && !/[{}]/.test(glob)) {
        patterns.push(glob);
      }
    }
  }
  return `{${[...new Set(patterns)].join(',')}}`;
}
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
  {
    type: 'function',
    function: {
      name: 'get_diagnostics',
      description:
        'Get the errors and warnings VS Code reports (compiler, linter). Pass a path for one file, or omit it for the whole workspace. ' +
        'Use after editing to check your change compiles.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional workspace-relative file path.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_symbols',
      description:
        'Find where functions, classes, methods, variables or types are defined, by name (uses the language server). Returns "path:line kind name".',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Symbol name or part of it.' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'rename_symbol',
      description:
        'Rename a symbol everywhere it is used, with the language server (safer than editing each file). ' +
        'Give the file, the 1-based line where the symbol appears, its current name and the new name. The user reviews the change.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file containing the symbol.' },
          line: { type: 'integer', description: '1-based line where the symbol appears.' },
          old_name: { type: 'string', description: 'Current name of the symbol.' },
          new_name: { type: 'string', description: 'New name.' },
        },
        required: ['path', 'line', 'old_name', 'new_name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_file',
      description: 'Delete a file from the workspace (it goes to the trash when possible). The user approves it first.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path.' },
        },
        required: ['path'],
      },
    },
  },
];

/** Semantic codebase search; offered to the agent only when an index exists. */
export const CODEBASE_SEARCH_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'codebase_search',
    description:
      'Search the indexed workspace by meaning (e.g. "where are HTTP retries handled"). Returns the most relevant code chunks with paths and line numbers. ' +
      'Use it to find code when you do not know file or symbol names; use search_text for exact strings.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What you are looking for, in plain words.' },
      },
      required: ['query'],
    },
  },
};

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
    case 'get_diagnostics':
      return p ? `Check problems in ${p}` : 'Check problems';
    case 'find_symbols':
      return `Find symbol "${String(args.query ?? '')}"`;
    case 'rename_symbol':
      return `Rename ${String(args.old_name ?? '')} → ${String(args.new_name ?? '')}`;
    case 'delete_file':
      return `Delete ${p}`;
    case 'codebase_search':
      return `Search codebase for "${String(args.query ?? '')}"`;
    default:
      return `${name}`;
  }
}

const BUILT_IN_TOOL_NAMES = new Set([
  'list_files',
  'read_file',
  'search_text',
  'edit_file',
  'write_file',
  'run_command',
  'get_diagnostics',
  'find_symbols',
  'rename_symbol',
  'delete_file',
  'codebase_search',
]);

export async function runAgentTool(name: string, rawArgs: string, ctx: ToolRunContext): Promise<ToolResult> {
  if (!BUILT_IN_TOOL_NAMES.has(name) && ctx.callExternalTool) {
    try {
      const external = await ctx.callExternalTool(name, rawArgs);
      if (external) {
        return external;
      }
    } catch (err) {
      return fail(message(err));
    }
  }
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
      case 'get_diagnostics':
        return getDiagnostics(args, ctx);
      case 'find_symbols':
        return await findSymbols(args, ctx);
      case 'rename_symbol':
        return await renameSymbol(args, ctx);
      case 'delete_file':
        return await deleteFile(args, ctx);
      case 'codebase_search':
        return await codebaseSearch(args, ctx);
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
  const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(ctx.root, pattern), excludeGlob(ctx.root), 300);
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
  if (args.is_regex) {
    const unsafe = unsafeRegexReason(query);
    if (unsafe) {
      return fail(unsafe);
    }
  }
  try {
    matcher = args.is_regex
      ? new RegExp(query, 'i')
      : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  } catch (err) {
    return fail(`Invalid regular expression: ${message(err)}`);
  }
  const include = typeof args.include === 'string' && args.include.trim() ? args.include.trim() : '**/*';
  const uris = (
    await vscode.workspace.findFiles(new vscode.RelativePattern(ctx.root, include), excludeGlob(ctx.root), 3000)
  )
    .filter((u) => !isSensitiveFileName(u.fsPath))
    .sort((a, b) => a.fsPath.localeCompare(b.fsPath));

  const loadSearchable = async (uri: vscode.Uri): Promise<string | undefined> => {
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.size > MAX_SEARCH_FILE_BYTES) {
        return undefined;
      }
    } catch {
      return undefined;
    }
    const text = await readText(uri);
    return text && !text.includes('\u0000') ? text : undefined;
  };

  const started = Date.now();
  let timedOut = false;
  const matches: string[] = [];
  for (let i = 0; i < uris.length && matches.length < 100; i += SEARCH_BATCH) {
    if (ctx.signal.aborted) {
      break;
    }
    if (Date.now() - started > SEARCH_TIME_LIMIT_MS) {
      timedOut = true;
      break;
    }
    const batch = uris.slice(i, i + SEARCH_BATCH);
    const texts = await Promise.all(batch.map(loadSearchable));
    batch.forEach((uri, j) => {
      const text = texts[j];
      if (!text || matches.length >= 100) {
        return;
      }
      const rel = toWorkspaceRelative(ctx.root.fsPath, uri.fsPath);
      const lines = text.split(/\r?\n/);
      for (let n = 0; n < lines.length && matches.length < 100; n++) {
        // Very long lines (minified files) are skipped: slow to scan and useless to show.
        if (lines[n].length <= 4000 && matcher.test(lines[n])) {
          matches.push(`${rel}:${n + 1}: ${lines[n].trim().slice(0, 200)}`);
        }
      }
    });
  }
  if (matches.length === 0) {
    return {
      output: timedOut ? `No matches for "${query}" before the search time limit; narrow "include".` : `No matches for "${query}".`,
      summary: 'No matches',
    };
  }
  const more =
    matches.length >= 100
      ? '\n(truncated at 100 matches)'
      : timedOut
        ? '\n(search stopped at the time limit; narrow "include" to search further)'
        : '';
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
  if (!vscode.workspace.isTrusted) {
    return fail('This workspace is in Restricted Mode, so the agent cannot change files. Trust the workspace first.');
  }
  const exists = original !== undefined;
  const diff = unifiedLineDiff(original ?? '', proposed);
  // Settings, git internals and CI files can change what runs without asking: always ask.
  const mustAsk = !ctx.settings.autoApproveEdits || isProtectedWorkspacePath(rel) || isSensitiveFileName(uri.fsPath);

  if (mustAsk) {
    const approved = await ctx.approve({ kind: 'edit', diff, file: { uri, exists, proposed } });
    if (!approved) {
      return {
        output: `The user rejected the change to ${rel}. Ask what they would like instead, or try a different approach.`,
        summary: 'Rejected',
        isError: true,
      };
    }
  }

  // The user may have edited the file while the approval was pending: never overwrite that.
  const current = await readText(uri);
  if (current !== original) {
    return fail(
      `${rel} changed while the edit was waiting for approval, so it was not applied. Read the file again and retry.`
    );
  }

  await ctx.beforeChange?.(uri);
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
  reportEvent('agentFileChanges');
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
  if (!vscode.workspace.isTrusted) {
    return fail('This workspace is in Restricted Mode, so the agent cannot run commands. Trust the workspace first.');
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

  const inTerminal = ctx.settings.runInTerminal
    ? await runInAgentTerminal(command, ctx.root, ctx.settings.commandTimeoutMs, ctx.signal)
    : undefined;
  reportEvent('agentCommands');
  const result = inTerminal ?? (await execShell(command, ctx.root.fsPath, ctx.settings.commandTimeoutMs, ctx.signal));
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
    const child = spawn(command, {
      cwd,
      shell,
      windowsHide: true,
      env: childEnv(),
      // No stdin: interactive prompts fail fast instead of hanging until the timeout.
      stdio: ['ignore', 'pipe', 'pipe'],
      // Own process group on POSIX so the whole tree can be killed.
      detached: process.platform !== 'win32',
    });
    const collector = new OutputCollector(MAX_OUTPUT_CHARS);
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    child.stdout?.on('data', (chunk: Buffer) => collector.add(outDecoder.write(chunk)));
    child.stderr?.on('data', (chunk: Buffer) => collector.add(errDecoder.write(chunk)));
    let timedOut = false;

    const kill = (): void => killTree(child);
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    signal.addEventListener('abort', kill, { once: true });

    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', kill);
      collector.add(outDecoder.end() + errDecoder.end());
      resolve({ code, output: collector.text(), timedOut });
    };
    child.on('error', (err) => {
      collector.add(`\n${err.message}`);
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}

// ---------------------------------------------------------------------------------------------
// Language-server tools

const SEVERITY_NAMES = ['error', 'warning', 'info', 'hint'] as const;

function getDiagnostics(args: Record<string, unknown>, ctx: ToolRunContext): ToolResult {
  const entries: Array<[vscode.Uri, readonly vscode.Diagnostic[]]> =
    typeof args.path === 'string' && args.path.trim()
      ? (() => {
          const { uri } = resolveArgPath(args.path, ctx);
          return [[uri, vscode.languages.getDiagnostics(uri)]];
        })()
      : vscode.languages.getDiagnostics();
  const lines: string[] = [];
  let errors = 0;
  let warnings = 0;
  for (const [uri, diagnostics] of entries) {
    const rel = toWorkspaceRelative(ctx.root.fsPath, uri.fsPath);
    if (rel.startsWith('..') || isSensitiveFileName(uri.fsPath)) {
      continue;
    }
    for (const d of diagnostics) {
      if (d.severity > vscode.DiagnosticSeverity.Warning) {
        continue;
      }
      if (d.severity === vscode.DiagnosticSeverity.Error) {
        errors++;
      } else {
        warnings++;
      }
      if (lines.length < 150) {
        const source = d.source ? ` (${d.source})` : '';
        lines.push(`${rel}:${d.range.start.line + 1}: [${SEVERITY_NAMES[d.severity]}]${source} ${d.message.split('\n')[0]}`);
      }
    }
  }
  if (lines.length === 0) {
    return { output: 'No errors or warnings reported.', summary: 'No problems' };
  }
  const more = errors + warnings > lines.length ? `\n(${errors + warnings - lines.length} more not shown)` : '';
  return { output: lines.join('\n') + more, summary: `${errors} error(s), ${warnings} warning(s)` };
}

async function findSymbols(args: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolResult> {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query) {
    return fail('query is required.');
  }
  const symbols =
    (await vscode.commands.executeCommand<vscode.SymbolInformation[] | undefined>(
      'vscode.executeWorkspaceSymbolProvider',
      query
    )) ?? [];
  const lines = symbols
    .filter((sym) => {
      const rel = toWorkspaceRelative(ctx.root.fsPath, sym.location.uri.fsPath);
      return !rel.startsWith('..') && !/(^|\/)(node_modules|dist|out)\//.test(rel);
    })
    .slice(0, 50)
    .map((sym) => {
      const rel = toWorkspaceRelative(ctx.root.fsPath, sym.location.uri.fsPath);
      const container = sym.containerName ? ` in ${sym.containerName}` : '';
      return `${rel}:${sym.location.range.start.line + 1} ${vscode.SymbolKind[sym.kind].toLowerCase()} ${sym.name}${container}`;
    });
  if (lines.length === 0) {
    return {
      output: `No symbols match "${query}". The language server may not be ready; try search_text.`,
      summary: 'No matches',
    };
  }
  return { output: lines.join('\n'), summary: `${lines.length} symbol(s)` };
}

async function renameSymbol(args: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolResult> {
  const { uri, rel } = resolveArgPath(args.path, ctx);
  const oldName = typeof args.old_name === 'string' ? args.old_name.trim() : '';
  const newName = typeof args.new_name === 'string' ? args.new_name.trim() : '';
  if (!oldName || !newName) {
    return fail('old_name and new_name are required.');
  }
  if (!vscode.workspace.isTrusted) {
    return fail('This workspace is in Restricted Mode, so the agent cannot change files. Trust the workspace first.');
  }
  const doc = await vscode.workspace.openTextDocument(uri);
  const requested = clampLine(args.line, 1, doc.lineCount);
  // Models are often a line or two off: look on the given line, then nearby lines.
  let position: vscode.Position | undefined;
  for (const delta of [0, -1, 1, -2, 2, -3, 3]) {
    const line = requested - 1 + delta;
    if (line < 0 || line >= doc.lineCount) {
      continue;
    }
    const match = new RegExp(`\\b${oldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).exec(doc.lineAt(line).text);
    if (match) {
      position = new vscode.Position(line, match.index);
      break;
    }
  }
  if (!position) {
    return fail(`"${oldName}" was not found near line ${requested} of ${rel}. Read the file and give the exact line.`);
  }
  let edit: vscode.WorkspaceEdit | undefined;
  try {
    edit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
      'vscode.executeDocumentRenameProvider',
      uri,
      position,
      newName
    );
  } catch (err) {
    return fail(`The language server could not rename "${oldName}": ${message(err)}`);
  }
  const entries = edit?.entries() ?? [];
  if (entries.length === 0) {
    return fail(`No rename is available for "${oldName}" here (no language server, or not a symbol).`);
  }
  for (const [fileUri] of entries) {
    const fileRel = toWorkspaceRelative(ctx.root.fsPath, fileUri.fsPath);
    if (fileRel.startsWith('..')) {
      return fail(`The rename would change ${fileUri.fsPath}, which is outside the workspace; it was not applied.`);
    }
  }
  const changeCount = entries.reduce((sum, [, edits]) => sum + edits.length, 0);
  const files = entries.map(([u]) => toWorkspaceRelative(ctx.root.fsPath, u.fsPath));
  const summary = `Rename ${oldName} → ${newName}: ${changeCount} change(s) in ${files.length} file(s):\n${files.slice(0, 20).map((f) => `  ${f}`).join('\n')}${files.length > 20 ? '\n  …' : ''}`;
  const protectedFile = files.some((f) => isProtectedWorkspacePath(f));
  if (!ctx.settings.autoApproveEdits || protectedFile) {
    const approved = await ctx.approve({ kind: 'edit', summary });
    if (!approved) {
      return { output: `The user rejected renaming ${oldName}.`, summary: 'Rejected', isError: true };
    }
  }
  for (const [fileUri] of entries) {
    await ctx.beforeChange?.(fileUri);
  }
  if (!(await vscode.workspace.applyEdit(edit as vscode.WorkspaceEdit))) {
    return fail('VS Code could not apply the rename.');
  }
  await vscode.workspace.saveAll(false);
  return { output: summary.replace(/^Rename/, 'Renamed'), summary: `${changeCount} change(s), ${files.length} file(s)` };
}

async function deleteFile(args: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolResult> {
  const { uri, rel } = resolveArgPath(args.path, ctx);
  if (!vscode.workspace.isTrusted) {
    return fail('This workspace is in Restricted Mode, so the agent cannot change files. Trust the workspace first.');
  }
  try {
    const stat = await vscode.workspace.fs.stat(uri);
    if (stat.type & vscode.FileType.Directory) {
      return fail(`${rel} is a folder; delete_file only deletes single files.`);
    }
  } catch {
    return fail(`File not found: ${rel}`);
  }
  // Deleting always asks, even with auto-approve on.
  const approved = await ctx.approve({ kind: 'edit', summary: `Delete ${rel}` });
  if (!approved) {
    return { output: `The user rejected deleting ${rel}.`, summary: 'Rejected', isError: true };
  }
  await ctx.beforeChange?.(uri);
  try {
    await vscode.workspace.fs.delete(uri, { useTrash: true });
  } catch {
    await vscode.workspace.fs.delete(uri, { useTrash: false });
  }
  return { output: `Deleted ${rel}.`, summary: 'Deleted' };
}

async function codebaseSearch(args: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolResult> {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query) {
    return fail('query is required.');
  }
  const result = await ctx.searchCodebase?.(query, ctx.signal);
  if (result === undefined) {
    return fail('The codebase index is not available. Use search_text or find_symbols instead.');
  }
  return { output: result || `Nothing relevant found for "${query}".`, summary: result ? 'Found results' : 'No matches' };
}

// ---------------------------------------------------------------------------------------------
// Helpers

/** Environment for agent commands: VS Code's own Electron variables would break node/electron CLIs. */
function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key === 'ELECTRON_RUN_AS_NODE' || key === 'ELECTRON_NO_ATTACH_CONSOLE' || key.startsWith('VSCODE_IPC')) {
      delete env[key];
    }
  }
  return env;
}

/** Kills a command and everything it started (dev servers, watchers). */
function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.pid === undefined) {
    return;
  }
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      process.kill(-child.pid, 'SIGTERM');
    }
  } catch {
    child.kill();
  }
}

/** Keeps the first and the last part of long command output, dropping the middle. */
export class OutputCollector {
  private head = '';
  private tail = '';
  private dropped = 0;

  constructor(private readonly max: number) {}

  public add(chunk: string): void {
    if (!chunk) {
      return;
    }
    const half = Math.floor(this.max / 2);
    if (this.head.length < half) {
      const take = chunk.slice(0, half - this.head.length);
      this.head += take;
      chunk = chunk.slice(take.length);
    }
    this.tail += chunk;
    if (this.tail.length > half * 2) {
      const cut = this.tail.length - half;
      this.dropped += cut;
      this.tail = this.tail.slice(cut);
    }
  }

  public text(): string {
    return this.dropped > 0 ? `${this.head}\n... [${this.dropped} characters omitted] ...\n${this.tail}` : this.head + this.tail;
  }
}

function resolveArgPath(value: unknown, ctx: ToolRunContext): { uri: vscode.Uri; rel: string } {
  const absolute = resolveWorkspacePath(ctx.root.fsPath, typeof value === 'string' ? value : '');
  assertRealPathInside(ctx.root.fsPath, absolute);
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
