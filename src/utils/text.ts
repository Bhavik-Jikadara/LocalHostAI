import { estimateTokens, trimTextToTokens } from '../context/tokenBudget';
/**
 * Pure text helpers shared by commands, chat, and providers.
 * This module must not import `vscode` so it can be unit tested in plain Node.
 */

/**
 * Strips leading/trailing Markdown code fences often emitted by 7B-class models
 * even when asked for raw code.
 */
export function stripMarkdownCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/^(`{3,})[\w+#.-]*[^\S\r\n]*\r?\n([\s\S]*?)\r?\n?\1$/);
  if (fenceMatch) {
    return fenceMatch[2];
  }
  return trimmed;
}

/**
 * Returns a Markdown code fence that is safe for `code`: one backtick longer than the longest
 * backtick run inside it (minimum three).
 */
export function fenceFor(code: string): string {
  let longest = 0;
  for (const run of code.match(/`+/g) ?? []) {
    longest = Math.max(longest, run.length);
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

/** Wraps code in a fence that the code itself cannot close early. */
export function fenceCode(languageId: string, code: string): string {
  const f = fenceFor(code);
  return `${f}${languageId}\n${code}\n${f}`;
}

/**
 * Returns the body of the first fenced code block in a Markdown response, or undefined
 * when the response contains no fenced block.
 */
export function extractFirstCodeBlock(markdown: string): string | undefined {
  const match = markdown.match(/(`{3,})[\w+#.-]*[^\S\r\n]*\r?\n([\s\S]*?)\r?\n?\1(?!`)/);
  return match ? match[2] : undefined;
}

/**
 * Like extractFirstCodeBlock, but also returns the fence's language tag (if any).
 */
export function extractFirstCodeBlockInfo(
  markdown: string
): { code: string; language: string | undefined } | undefined {
  const match = markdown.match(/```([\w+#.-]*)[^\S\r\n]*\r?\n([\s\S]*?)\r?\n?```/);
  if (!match) {
    return undefined;
  }
  return { code: match[2], language: match[1] || undefined };
}

/**
 * Extracts code from a model response that was asked to return only code:
 * prefers the first fenced block, otherwise falls back to the whole (de-fenced) text.
 */
export function extractCodeFromResponse(raw: string): string {
  // Reasoning models may draft code inside <think>; only the final answer counts.
  const trimmed = stripThinking(raw).trim();
  if (!trimmed) {
    return '';
  }
  // Whole response is a single fenced block.
  const whole = stripMarkdownCodeFences(trimmed);
  if (whole !== trimmed) {
    return whole;
  }
  // Model added prose around a fenced block.
  const block = extractFirstCodeBlock(trimmed);
  return block ?? trimmed;
}

/**
 * Normalizes a generated commit message: removes code fences, wrapping quotes,
 * and "Commit message:" style preambles, and trims trailing whitespace on each line.
 */
export function cleanCommitMessage(raw: string): string {
  let text = stripMarkdownCodeFences(stripThinking(raw)).trim();
  text = text.replace(/^(?:here(?:'s| is) (?:a|the|your) )?commit message:?\s*\n?/i, '');
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'")) ||
    (text.startsWith('`') && text.endsWith('`'))
  ) {
    text = text.slice(1, -1);
  }
  return text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .join('\n')
    .trim();
}

/**
 * Trims a unified diff to roughly maxChars, keeping whole lines and noting the truncation.
 */
export function trimDiffForPrompt(diff: string, maxChars: number): string {
  if (diff.length <= maxChars) {
    return diff;
  }
  const marker = '\n... [diff truncated to fit context budget]';
  const budget = Math.max(0, maxChars - marker.length);
  const cut = diff.lastIndexOf('\n', budget);
  return diff.slice(0, cut > 0 ? cut : budget) + marker;
}

export interface PromptTemplateVariables {
  selection: string;
  file: string;
  fileName: string;
  language: string;
  input: string;
}

const TEMPLATE_VARIABLE_PATTERN = /\$\{(selection|file|fileName|language|input)\}/g;

/**
 * Substitutes `${selection}`, `${file}`, `${fileName}`, `${language}`, and `${input}`
 * placeholders in a user-defined prompt template. Unknown placeholders are left as-is.
 */
export function renderPromptTemplate(template: string, vars: PromptTemplateVariables): string {
  return template.replace(TEMPLATE_VARIABLE_PATTERN, (_match, name: keyof PromptTemplateVariables) => vars[name]);
}

export function templateUsesVariable(template: string, name: keyof PromptTemplateVariables): boolean {
  return template.includes(`\${${name}}`);
}

/**
 * Splits "name rest of prompt" into the first word and the remainder.
 */
export function splitFirstWord(text: string): { first: string; rest: string } {
  const trimmed = text.trim();
  const match = trimmed.match(/^(\S+)\s*([\s\S]*)$/);
  if (!match) {
    return { first: '', rest: '' };
  }
  return { first: match[1], rest: match[2] };
}

/**
 * Removes `<think>...</think>` reasoning blocks (emitted by Qwen3, DeepSeek-R1 and similar models)
 * so they are not replayed into later prompts. An unterminated block is removed to the end.
 */
export function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?(?:<\/think>|$)/g, '').replace(/^\s+/, '');
}

/** An untracked file for a commit-message prompt; no content for binary or secret files. */
export interface UntrackedFile {
  path: string;
  content?: string;
  truncated?: boolean;
}

/** Formats untracked files like `git diff` new-file entries. */
export function formatUntrackedFiles(files: readonly UntrackedFile[]): string {
  return files
    .map((f) => {
      const head = `diff --git a/${f.path} b/${f.path}\nnew file (untracked)\n--- /dev/null\n+++ b/${f.path}`;
      if (f.content === undefined) {
        return `${head}\n[contents not shown]`;
      }
      const lines = f.content.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
      return `${head}\n${lines.map((l) => `+${l}`).join('\n')}${f.truncated ? '\n[truncated]' : ''}`;
    })
    .join('\n');
}

const FENCE_LANGUAGE_ALIASES: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescriptreact',
  js: 'javascript',
  jsx: 'javascriptreact',
  py: 'python',
  rb: 'ruby',
  rs: 'rust',
  sh: 'shellscript',
  bash: 'shellscript',
  zsh: 'shellscript',
  shell: 'shellscript',
  ps1: 'powershell',
  cs: 'csharp',
  'c#': 'csharp',
  'c++': 'cpp',
  kt: 'kotlin',
  yml: 'yaml',
  md: 'markdown',
};

/** VS Code language id for a code fence's language tag (`ts` → `typescript`). */
export function languageIdForFence(tag: string | undefined): string | undefined {
  if (!tag) {
    return undefined;
  }
  const lower = tag.toLowerCase();
  return FENCE_LANGUAGE_ALIASES[lower] ?? lower;
}

/**
 * Renders a prompt template, shortening only the code variables (`selection`, `file`) when the
 * result would exceed `maxTokens`, so the user's own instruction is never cut.
 * Returns undefined when even the instruction alone does not fit.
 */
export function renderPromptTemplateWithin(
  template: string,
  variables: PromptTemplateVariables,
  maxTokens: number
): string | undefined {
  const full = renderPromptTemplate(template, variables);
  if (estimateTokens(full) <= maxTokens) {
    return full;
  }
  const codeKeys = (['selection', 'file'] as const).filter((k) => variables[k] && templateUsesVariable(template, k));
  const withoutCode = { ...variables };
  codeKeys.forEach((k) => (withoutCode[k] = ''));
  const overhead = estimateTokens(renderPromptTemplate(template, withoutCode));
  const available = maxTokens - overhead - 16 * codeKeys.length;
  if (codeKeys.length === 0 || available < 64) {
    return undefined;
  }
  const each = Math.floor(available / codeKeys.length);
  const trimmed = { ...variables };
  codeKeys.forEach((k) => (trimmed[k] = trimTextToTokens(variables[k], each)));
  return renderPromptTemplate(template, trimmed);
}

/**
 * Where generated tests for `filePath` would conventionally live, next to it, or undefined when
 * the language keeps tests inside the source file (Rust) or has no convention here.
 */
export function suggestTestFilePath(filePath: string, languageId: string): string | undefined {
  const match = /^(.*?)([^\\/]+?)(\.[^.\\/]+)?$/.exec(filePath);
  if (!match) {
    return undefined;
  }
  const [, dir, base, ext = ''] = match;
  if (/\.(test|spec)$/i.test(base) || /^test_/i.test(base) || /_test$/i.test(base) || /Tests?$/.test(base)) {
    return undefined;
  }
  const cap = base.charAt(0).toUpperCase() + base.slice(1);
  switch (languageId) {
    case 'typescript':
    case 'javascript':
    case 'typescriptreact':
    case 'javascriptreact':
    case 'vue':
    case 'svelte':
      return `${dir}${base}.test${ext}`;
    case 'python':
      return `${dir}test_${base}${ext}`;
    case 'go':
      return `${dir}${base}_test${ext}`;
    case 'ruby':
      return `${dir}${base}_test${ext}`;
    case 'java':
    case 'kotlin':
    case 'php':
      return `${dir}${cap}Test${ext}`;
    case 'csharp':
      return `${dir}${cap}Tests${ext}`;
    case 'dart':
      return `${dir}${base}_test${ext}`;
    default:
      return undefined;
  }
}
