import * as vscode from 'vscode';
import { cleanTerminalOutput } from './terminalText';

const TERMINAL_NAME = 'LocalHost AI Agent';
const SHELL_INTEGRATION_WAIT_MS = 4000;

export interface TerminalRunResult {
  code: number | null;
  output: string;
  timedOut: boolean;
}

let agentTerminal: vscode.Terminal | undefined;
let busy = false;
/** After shell integration fails to start, use hidden processes for a while instead of waiting. */
let unavailableUntil = 0;

/** True when this VS Code build has the shell integration API (1.93+). */
export function terminalRunnerSupported(): boolean {
  const w = vscode.window as { onDidEndTerminalShellExecution?: unknown; onDidChangeTerminalShellIntegration?: unknown };
  return typeof w.onDidEndTerminalShellExecution === 'function' && typeof w.onDidChangeTerminalShellIntegration === 'function';
}

/**
 * Runs a command in a visible "LocalHost AI Agent" terminal through shell integration, so the
 * user sees it run (and can answer prompts), and returns its output and exit code.
 * Returns undefined when shell integration is not available; callers then run the command
 * in a hidden process instead.
 */
export async function runInAgentTerminal(
  command: string,
  cwd: vscode.Uri,
  timeoutMs: number,
  signal: AbortSignal
): Promise<TerminalRunResult | undefined> {
  if (!terminalRunnerSupported() || Date.now() < unavailableUntil) {
    return undefined;
  }
  const terminal = await acquireTerminal(cwd);
  const integration = terminal && (await waitForShellIntegration(terminal));
  if (!terminal || !integration) {
    unavailableUntil = Date.now() + 10 * 60 * 1000;
    terminal?.dispose();
    if (agentTerminal === terminal) {
      agentTerminal = undefined;
    }
    return undefined;
  }

  busy = true;
  terminal.show(true);
  try {
    const execution = integration.executeCommand(command);
    let output = '';
    let exitCode: number | undefined;
    let timedOut = false;

    const ended = new Promise<void>((resolve) => {
      const sub = vscode.window.onDidEndTerminalShellExecution((e) => {
        if (e.execution === execution) {
          exitCode = e.exitCode;
          sub.dispose();
          resolve();
        }
      });
    });
    const reading = (async () => {
      for await (const data of execution.read()) {
        output += data;
        if (output.length > 2_000_000) {
          output = output.slice(-1_000_000);
        }
      }
    })().catch(() => undefined);

    const interrupt = (): void => terminal.sendText('\x03', false);
    const timer = setTimeout(() => {
      timedOut = true;
      interrupt();
    }, timeoutMs);
    signal.addEventListener('abort', interrupt, { once: true });
    try {
      await Promise.race([
        ended,
        // If Ctrl+C was sent but the shell never reports the end, give up after a short grace.
        new Promise<void>((resolve) => {
          const check = setInterval(() => {
            if (timedOut || signal.aborted) {
              clearInterval(check);
              setTimeout(resolve, 3000);
            }
          }, 250);
          void ended.then(() => clearInterval(check));
        }),
      ]);
      // Let the reader drain what the shell already printed.
      await Promise.race([reading, new Promise((r) => setTimeout(r, 300))]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', interrupt);
    }
    return { code: exitCode ?? null, output: cleanTerminalOutput(output), timedOut };
  } finally {
    busy = false;
  }
}

/** Reuses the agent terminal when it is idle and in the workspace folder, else opens a new one. */
async function acquireTerminal(cwd: vscode.Uri): Promise<vscode.Terminal | undefined> {
  if (agentTerminal && agentTerminal.exitStatus === undefined && !busy) {
    const at = agentTerminal.shellIntegration?.cwd;
    if (!at || at.fsPath === cwd.fsPath) {
      return agentTerminal;
    }
  }
  if (agentTerminal && !busy) {
    agentTerminal.dispose();
  }
  agentTerminal = vscode.window.createTerminal({
    name: TERMINAL_NAME,
    cwd,
    iconPath: new vscode.ThemeIcon('hubot'),
    isTransient: true,
  });
  return agentTerminal;
}

function waitForShellIntegration(terminal: vscode.Terminal): Promise<vscode.TerminalShellIntegration | undefined> {
  if (terminal.shellIntegration) {
    return Promise.resolve(terminal.shellIntegration);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      sub.dispose();
      resolve(undefined);
    }, SHELL_INTEGRATION_WAIT_MS);
    const sub = vscode.window.onDidChangeTerminalShellIntegration((e) => {
      if (e.terminal === terminal) {
        clearTimeout(timer);
        sub.dispose();
        resolve(e.shellIntegration);
      }
    });
  });
}

/** Closes the agent terminal (extension shutdown). */
export function disposeAgentTerminal(): void {
  agentTerminal?.dispose();
  agentTerminal = undefined;
}
