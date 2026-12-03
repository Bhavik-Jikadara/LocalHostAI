import * as vscode from 'vscode';
import { formatUntrackedFiles, type UntrackedFile } from '../utils/text';
import { isSensitiveFileName } from '../utils/sensitive';

/**
 * Minimal typings for the built-in `vscode.git` extension API (v1).
 * Only the members LocalHost AI uses are declared.
 */
export interface GitRepository {
  readonly rootUri: vscode.Uri;
  readonly inputBox: { value: string };
  diff(cached?: boolean): Promise<string>;
  readonly state?: {
    readonly workingTreeChanges?: ReadonlyArray<{ readonly uri: vscode.Uri; readonly status: number }>;
    readonly untrackedChanges?: ReadonlyArray<{ readonly uri: vscode.Uri; readonly status: number }>;
  };
  log(options?: { maxEntries?: number }): Promise<Array<{ message: string }>>;
}

interface GitApi {
  readonly repositories: GitRepository[];
  getRepository(uri: vscode.Uri): GitRepository | null;
}

interface GitExtension {
  getAPI(version: 1): GitApi;
}

export async function getGitApi(): Promise<GitApi | undefined> {
  const ext = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (!ext) {
    return undefined;
  }
  try {
    const exports = ext.isActive ? ext.exports : await ext.activate();
    return exports.getAPI(1);
  } catch {
    return undefined;
  }
}

/**
 * Picks the repository for a command: the SCM provider it was invoked from, the active
 * editor's repository, the only repository, or one chosen by the user.
 */
export async function pickRepository(
  api: GitApi,
  scmArg?: { rootUri?: vscode.Uri }
): Promise<GitRepository | undefined> {
  if (scmArg?.rootUri) {
    const match = api.getRepository(scmArg.rootUri);
    if (match) {
      return match;
    }
  }
  if (api.repositories.length <= 1) {
    return api.repositories[0];
  }
  const activeUri = vscode.window.activeTextEditor?.document.uri;
  if (activeUri) {
    const match = api.getRepository(activeUri);
    if (match) {
      return match;
    }
  }
  const picked = await vscode.window.showQuickPick(
    api.repositories.map((repo) => ({ label: vscode.workspace.asRelativePath(repo.rootUri), repo })),
    { title: vscode.l10n.t('LocalHost AI: Choose a repository') }
  );
  return picked?.repo;
}

/** The git extension's Status.UNTRACKED. */
const STATUS_UNTRACKED = 7;
const MAX_UNTRACKED_FILES = 20;
const MAX_UNTRACKED_BYTES = 4000;

/**
 * Staged diff, or the working-tree diff when nothing is staged. Untracked files are not in
 * `git diff`, so they are added as new-file entries (secret files by name only).
 */
export async function getChangesForCommit(
  repo: GitRepository
): Promise<{ diff: string; staged: boolean }> {
  const staged = await repo.diff(true);
  if (staged.trim()) {
    return { diff: staged, staged: true };
  }
  const working = await repo.diff(false);
  const untracked = await readUntrackedFiles(repo);
  return { diff: [working.trimEnd(), formatUntrackedFiles(untracked)].filter(Boolean).join('\n'), staged: false };
}

async function readUntrackedFiles(repo: GitRepository): Promise<UntrackedFile[]> {
  const changes = [...(repo.state?.untrackedChanges ?? []), ...(repo.state?.workingTreeChanges ?? [])].filter(
    (c) => c.status === STATUS_UNTRACKED
  );
  const seen = new Set<string>();
  const files: UntrackedFile[] = [];
  for (const change of changes) {
    const key = change.uri.toString();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const path = vscode.workspace.asRelativePath(change.uri, false);
    if (files.length >= MAX_UNTRACKED_FILES || isSensitiveFileName(change.uri.fsPath)) {
      files.push({ path });
      continue;
    }
    try {
      const bytes = await vscode.workspace.fs.readFile(change.uri);
      const binary = bytes.subarray(0, 8000).includes(0);
      files.push({
        path,
        content: binary ? undefined : new TextDecoder().decode(bytes.subarray(0, MAX_UNTRACKED_BYTES)),
        truncated: bytes.length > MAX_UNTRACKED_BYTES,
      });
    } catch {
      files.push({ path });
    }
  }
  return files;
}

/** Recent commit subjects, used to match the repository's message style. */
export async function getRecentSubjects(repo: GitRepository, count = 8): Promise<string[]> {
  try {
    const commits = await repo.log({ maxEntries: count });
    return commits.map((c) => c.message.split('\n')[0].trim()).filter(Boolean);
  } catch {
    return [];
  }
}
