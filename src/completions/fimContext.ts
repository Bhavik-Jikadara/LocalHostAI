/**
 * Pure helpers for inline (fill-in-the-middle) completions: which model to use, and which code
 * from other files to show it. Must not import `vscode` (unit tested).
 */

export interface FimCandidate {
  providerId: string;
  id: string;
  caps: { chat: boolean; fim: boolean; loaded?: boolean; parameterSize?: string; source?: 'server' | 'name' };
}

/** Code models known to be trained for fill-in-the-middle, best first. */
const FIM_FAMILIES = [/qwen2\.5-coder|qwen3-coder/i, /deepseek-coder/i, /codestral/i, /starcoder2/i, /codegemma/i, /granite.*code/i, /codellama/i];

/** "1.5B" → 1.5, "7.6B" → 7.6, "500M" → 0.5. Unknown sizes count as 7B. */
export function parameterBillions(size: string | undefined, id = ''): number {
  const source = size ?? id.match(/(\d+(?:\.\d+)?)\s*[bm]\b/i)?.[0];
  const m = source?.match(/(\d+(?:\.\d+)?)\s*([bm])/i);
  if (!m) {
    return 7;
  }
  const n = Number(m[1]);
  return m[2].toLowerCase() === 'm' ? n / 1000 : n;
}

/**
 * Chooses the model for inline completions.
 * - `configured` ("provider:model" or "model") wins when it is installed.
 * - Otherwise the best FIM-capable model: small (≤ 8B, fast enough to type against), loaded
 *   in memory, then smaller, then a known FIM family.
 * - Otherwise the active model, but only when nothing says it can't do FIM (custom servers).
 */
export function pickFimModel<T extends FimCandidate>(
  models: readonly T[],
  configured: string,
  active?: { providerId: string; id: string }
): T | undefined {
  const wanted = configured.trim();
  if (wanted) {
    const exact = models.find((m) => `${m.providerId}:${m.id}` === wanted) ?? models.find((m) => m.id === wanted);
    if (exact) {
      return exact;
    }
  }
  const family = (id: string): number => {
    const i = FIM_FAMILIES.findIndex((re) => re.test(id));
    return i < 0 ? FIM_FAMILIES.length : i;
  };
  const fim = models
    .filter((m) => m.caps.fim)
    .map((m) => ({ m, size: parameterBillions(m.caps.parameterSize, m.id) }))
    .sort(
      (a, b) =>
        Number(a.size > 8) - Number(b.size > 8) ||
        Number(Boolean(b.m.caps.loaded)) - Number(Boolean(a.m.caps.loaded)) ||
        a.size - b.size ||
        family(a.m.id) - family(b.m.id) ||
        a.m.id.localeCompare(b.m.id)
    );
  if (fim.length > 0) {
    return fim[0].m;
  }
  const current = active && models.find((m) => m.providerId === active.providerId && m.id === active.id);
  return current && current.caps.chat && current.caps.source !== 'server' ? current : undefined;
}

// ---------------------------------------------------------------------------------------------
// Cross-file context

export interface SourceFile {
  /** Workspace-relative path. */
  path: string;
  text: string;
}

export interface Snippet {
  path: string;
  startLine: number;
  text: string;
  score: number;
}

/** Keywords shared by all code; they say nothing about whether two snippets are related. */
const KEYWORDS = new Set(
  (
    'abstract and any as async await boolean break case catch class const continue def default del delete do elif else enum ' +
    'except export extends false final finally fn for from func function go if impl implements import in instanceof interface ' +
    'is let match mod mut new nil none not null number object or package pass private protected pub public raise readonly ' +
    'return self static str string struct super switch this throw throws true try type typeof undefined use var void while with yield'
  ).split(' ')
);

export function identifierSet(text: string): Set<string> {
  return new Set((text.match(/[A-Za-z_$][A-Za-z0-9_$]{2,}/g) ?? []).filter((w) => !KEYWORDS.has(w.toLowerCase())));
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) {
    return 0;
  }
  let shared = 0;
  for (const x of a) {
    if (b.has(x)) {
      shared++;
    }
  }
  return shared / (a.size + b.size - shared);
}

/**
 * The windows of other files that share the most identifiers with the code around the cursor
 * (at most one per file), best first, within `maxChars` in total.
 */
export function bestSnippets(
  query: string,
  files: readonly SourceFile[],
  options: { windowLines?: number; step?: number; maxSnippets?: number; maxChars?: number; minScore?: number } = {}
): Snippet[] {
  const { windowLines = 24, step = 12, maxSnippets = 3, maxChars = 1800, minScore = 0.08 } = options;
  const q = identifierSet(query);
  if (q.size === 0) {
    return [];
  }
  const best: Snippet[] = [];
  for (const file of files) {
    const lines = file.text.split(/\r?\n/);
    let top: Snippet | undefined;
    for (let start = 0; start < lines.length; start += step) {
      const text = lines.slice(start, start + windowLines).join('\n');
      const score = jaccard(q, identifierSet(text));
      if (!top || score > top.score) {
        top = { path: file.path, startLine: start + 1, text, score };
      }
      if (start + windowLines >= lines.length) {
        break;
      }
    }
    if (top && top.score >= minScore && top.text.trim()) {
      best.push(top);
    }
  }
  best.sort((a, b) => b.score - a.score);
  const picked: Snippet[] = [];
  let used = 0;
  for (const s of best) {
    if (picked.length >= maxSnippets) {
      break;
    }
    const text = s.text.length > maxChars - used ? s.text.slice(0, Math.max(0, maxChars - used)) : s.text;
    if (text.trim().length < 40) {
      continue;
    }
    picked.push({ ...s, text });
    used += text.length;
  }
  return picked;
}

const HASH = new Set([
  'python', 'shellscript', 'ruby', 'perl', 'r', 'yaml', 'toml', 'dockerfile', 'makefile', 'powershell',
  'elixir', 'julia', 'coffeescript', 'nim', 'crystal',
]);
const DASHES = new Set(['sql', 'lua', 'haskell', 'elm', 'ada', 'vhdl']);
const SLASHES = new Set([
  'javascript', 'typescript', 'javascriptreact', 'typescriptreact', 'java', 'c', 'cpp', 'csharp', 'go',
  'rust', 'swift', 'kotlin', 'scala', 'dart', 'php', 'groovy', 'objective-c', 'objective-cpp', 'fsharp',
  'zig', 'vue', 'svelte', 'jsonc', 'proto', 'solidity', 'd',
]);

/** Line-comment marker for a language, or undefined when it has none (no cross-file context). */
export function lineComment(languageId: string): string | undefined {
  if (SLASHES.has(languageId)) {
    return '//';
  }
  if (HASH.has(languageId)) {
    return '#';
  }
  if (DASHES.has(languageId)) {
    return '--';
  }
  return undefined;
}

/** The snippets as a comment block to put before the FIM prefix; '' when there are none. */
export function formatCrossFileContext(snippets: readonly Snippet[], languageId: string): string {
  const c = lineComment(languageId);
  if (!c || snippets.length === 0) {
    return '';
  }
  const out: string[] = [];
  for (const s of snippets) {
    out.push(`${c} Path: ${s.path}`);
    for (const line of s.text.split('\n')) {
      out.push(line ? `${c} ${line}` : c);
    }
  }
  return `${out.join('\n')}\n`;
}

/** Languages whose files may give each other useful context. */
export function sameLanguageFamily(a: string, b: string): boolean {
  const family = (id: string): string =>
    /^(java|type)script(react)?$/.test(id) || id === 'vue' || id === 'svelte' ? 'js' : id === 'c' || id === 'cpp' ? 'c' : id;
  return family(a) === family(b);
}

/** Strips fences some models add around completions; '' when nothing useful is left. */
export function cleanInlineCompletion(raw: string): string {
  const withoutFences = raw.replace(/^```[\w-]*\r?\n?/, '').replace(/\r?\n?```[\s\S]*$/, '');
  return withoutFences.trimEnd() ? withoutFences : '';
}
