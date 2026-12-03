/**
 * Fuzzy ranking of workspace paths for the composer's @-mention menu.
 * Must not import `vscode` (unit tested).
 */

/**
 * Scores how well `query` matches `path`: exact file name > file-name prefix > file-name
 * substring > path substring > subsequence. Returns -1 when it does not match at all.
 */
export function scoreMentionPath(path: string, query: string): number {
  const q = query.toLowerCase();
  const p = path.toLowerCase();
  const name = p.slice(p.lastIndexOf('/') + 1);
  const stem = name.replace(/\.[^.]+$/, '');
  if (!q) {
    return 1;
  }
  if (name === q || stem === q) {
    return 1000 - p.length / 100;
  }
  if (name.startsWith(q)) {
    return 800 - p.length / 100;
  }
  if (name.includes(q)) {
    return 600 - p.length / 100;
  }
  if (p.includes(q)) {
    return 400 - p.length / 100;
  }
  // Subsequence match (e.g. "cbi" → codebaseIndex), rewarding consecutive letters.
  let qi = 0;
  let run = 0;
  let score = 0;
  for (let i = 0; i < p.length && qi < q.length; i++) {
    if (p[i] === q[qi]) {
      qi++;
      run++;
      score += run;
    } else {
      run = 0;
    }
  }
  return qi === q.length ? 100 + score - p.length / 100 : -1;
}

/** The `limit` best matching paths, best first. With no query, the shortest paths. */
export function rankMentionPaths(paths: readonly string[], query: string, limit: number): string[] {
  return paths
    .map((path) => ({ path, score: scoreMentionPath(path, query) }))
    .filter((x) => x.score >= 0)
    .sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path))
    .slice(0, limit)
    .map((x) => x.path);
}

/**
 * Finds an @-mention being typed just before the caret: returns its start index and query,
 * or undefined. "@" must start the text or follow whitespace (so emails are ignored).
 */
export function activeMention(text: string, caret: number): { start: number; query: string } | undefined {
  const before = text.slice(0, caret);
  const match = /(^|\s)@([\w./\\-]*)$/.exec(before);
  if (!match) {
    return undefined;
  }
  return { start: before.length - match[2].length - 1, query: match[2] };
}
