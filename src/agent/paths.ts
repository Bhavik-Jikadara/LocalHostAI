import * as fs from 'fs';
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

/**
 * Throws when `absolute` (or its nearest existing ancestor) resolves through a symlink to a
 * location outside the real workspace root. Lexical checks alone let `link -> /etc` escape.
 */
export function assertRealPathInside(root: string, absolute: string): void {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync.native(root);
  } catch {
    return; // Root is gone; the lexical check already passed.
  }
  let probe = absolute;
  // Walk up to the nearest part that exists (new files do not exist yet).
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) {
      return;
    }
    probe = parent;
  }
  const real = fs.realpathSync.native(probe);
  const relative = path.relative(realRoot, real);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Path "${absolute}" resolves outside the workspace folder through a symbolic link.`);
  }
}

/**
 * Workspace paths an agent edit must always ask about, even with auto-approve on: editor and
 * extension settings (which could enable auto-approved commands), git internals, CI workflows.
 */
export function isProtectedWorkspacePath(relative: string): boolean {
  const p = relative.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  return (
    p === '.vscode' ||
    p.startsWith('.vscode/') ||
    p === '.git' ||
    p.startsWith('.git/') ||
    p.startsWith('.github/workflows/') ||
    p.endsWith('.code-workspace') ||
    p.startsWith('.devcontainer/') ||
    p === '.gitattributes' ||
    p === '.npmrc'
  );
}

/**
 * Rejects regular expressions likely to backtrack catastrophically (nested or overlapping
 * quantifiers such as `(a+)+` or `(a|a)*`) and very long patterns. Returns a reason, or undefined.
 */
export function unsafeRegexReason(pattern: string): string | undefined {
  if (pattern.length > 300) {
    return 'The pattern is too long (300 characters at most).';
  }
  if (/\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*[+*{]/.test(pattern)) {
    return 'Nested quantifiers like (a+)+ can hang the search. Simplify the pattern.';
  }
  if (/\\[1-9]/.test(pattern)) {
    return 'Back-references are not supported in search patterns.';
  }
  return undefined;
}
