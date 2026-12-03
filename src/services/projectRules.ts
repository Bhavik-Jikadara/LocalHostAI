import * as vscode from 'vscode';
import { formatProjectRules, PROJECT_RULE_SOURCES, type RuleFile } from '../context/projectRules';

const MAX_RULE_FILE_BYTES = 64 * 1024;

/**
 * Reads the project rule files for a workspace folder (AGENTS.md, .localhostai/rules.md,
 * .localhostai/rules/*.md). Returns '' when disabled, the workspace is untrusted (rules
 * are instructions to the model, so an untrusted repository must not set them), or none exist.
 */
export async function loadProjectRules(folder: vscode.WorkspaceFolder | undefined): Promise<string> {
  const cfg = vscode.workspace.getConfiguration('localhostAI');
  if (!folder || !vscode.workspace.isTrusted || !cfg.get<boolean>('projectRules.enabled', true)) {
    return '';
  }
  const maxChars = Math.min(32000, Math.max(500, cfg.get<number>('projectRules.maxChars', 6000)));
  const files: RuleFile[] = [];
  for (const source of PROJECT_RULE_SOURCES) {
    if (source.endsWith('/')) {
      const dir = vscode.Uri.joinPath(folder.uri, source);
      let entries: [string, vscode.FileType][] = [];
      try {
        entries = await vscode.workspace.fs.readDirectory(dir);
      } catch {
        continue;
      }
      for (const [name, type] of entries.sort(([a], [b]) => a.localeCompare(b))) {
        if (type === vscode.FileType.File && name.toLowerCase().endsWith('.md')) {
          await pushFile(files, vscode.Uri.joinPath(dir, name), `${source}${name}`);
        }
      }
    } else {
      await pushFile(files, vscode.Uri.joinPath(folder.uri, source), source);
    }
  }
  return formatProjectRules(files, maxChars);
}

/** The workspace folder for an editor, or the first one. */
export function folderFor(editor: vscode.TextEditor | undefined): vscode.WorkspaceFolder | undefined {
  return (editor && vscode.workspace.getWorkspaceFolder(editor.document.uri)) ?? vscode.workspace.workspaceFolders?.[0];
}

async function pushFile(files: RuleFile[], uri: vscode.Uri, path: string): Promise<void> {
  try {
    const stat = await vscode.workspace.fs.stat(uri);
    if (stat.size > MAX_RULE_FILE_BYTES) {
      return;
    }
    const bytes = await vscode.workspace.fs.readFile(uri);
    files.push({ path, content: new TextDecoder('utf-8').decode(bytes) });
  } catch {
    // Missing files are normal.
  }
}
