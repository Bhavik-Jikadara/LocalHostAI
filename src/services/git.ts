import * as vscode from 'vscode';

/**
 * Minimal typings for the built-in `vscode.git` extension API (v1).
 * Only the members LocalHost AI uses are declared.
 */
export interface GitRepository {
  readonly rootUri: vscode.Uri;
  readonly inputBox: { value: string };
  diff(cached?: boolean): Promise<string>;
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

/** Staged diff, or the working-tree diff when nothing is staged. */
export async function getChangesForCommit(
  repo: GitRepository
): Promise<{ diff: string; staged: boolean }> {
  const staged = await repo.diff(true);
  if (staged.trim()) {
    return { diff: staged, staged: true };
  }
  return { diff: await repo.diff(false), staged: false };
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
