import * as path from 'path';

/**
 * Resolves a model-supplied path against the workspace root and refuses anything outside it.
 * Accepts relative paths, `./`-prefixed paths, and absolute paths that lie inside the root.
 * This module must not import `vscode` so it can be unit tested in plain Node.
 */
export function resolveWorkspacePath(root: string, input: string): string {
  const cleaned = String(input ?? '').trim().replace(/^["'`]|["'`]$/g, '');
  if (!cleaned) {
    throw new Error('A file path is required.');
  }
  const inside = (candidate: string): boolean => {
    const relative = path.relative(root, candidate);
    return !relative.startsWith('..') && !path.isAbsolute(relative);
  };
  const resolved = path.resolve(root, cleaned);
  if (inside(resolved)) {
    return resolved;
  }
  // Models often write workspace paths with a leading slash ("/src/app.ts"); treat those as
  // workspace-relative. The result is still confined to the workspace.
  if (/^[\\/]/.test(cleaned) && !/^[\\/]{2}/.test(cleaned)) {
    const rooted = path.resolve(root, cleaned.replace(/^[\\/]+/, ''));
    if (inside(rooted)) {
      return rooted;
    }
  }
  throw new Error(`Path "${cleaned}" is outside the workspace folder; only workspace files can be used.`);
}

/** Workspace-relative display path with forward slashes. */
export function toWorkspaceRelative(root: string, absolute: string): string {
  return path.relative(root, absolute).split(path.sep).join('/') || '.';
}
