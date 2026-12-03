/**
 * Next-edit suggestions: after the developer changes something, predict the follow-up edit
 * (other uses of a renamed thing, the rest of a pattern, what the change broke).
 * Pure prompt building and diffing; must not import `vscode` (unit tested).
 */

import type { ChatMessage } from '../provider/types';
import { stripThinking } from '../utils/text';

export const CURSOR_MARKER = '<|cursor|>';

/** One recent change, as whole lines. `line` is 0-based in the file after the change. */
export interface EditRecord {
  line: number;
  before: string[];
  after: string[];
}

/** A proposed replacement of lines [startLine, endLine) (0-based, in the file) with `newLines`. */
export interface NextEditHunk {
  startLine: number;
  endLine: number;
  newLines: string[];
}

/**
 * The single changed region between two line lists (common prefix and suffix removed), or
 * undefined when they are equal.
 */
export function lineHunk(before: readonly string[], after: readonly string[]): { start: number; beforeEnd: number; afterEnd: number } | undefined {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    start++;
  }
  if (start === before.length && start === after.length) {
    return undefined;
  }
  let b = before.length;
  let a = after.length;
  while (b > start && a > start && before[b - 1] === after[a - 1]) {
    b--;
    a--;
  }
  return { start, beforeEnd: b, afterEnd: a };
}

/**
 * Adds a change to the edit history: typing on the same lines extends the last record instead of
 * adding one per keystroke. Keeps the newest `max` records.
 */
export function recordEdit(history: readonly EditRecord[], edit: EditRecord, max = 5): EditRecord[] {
  const last = history[history.length - 1];
  if (last && edit.line >= last.line && edit.line <= last.line + Math.max(1, last.after.length)) {
    const offset = edit.line - last.line;
    const after = [...last.after.slice(0, offset), ...edit.after, ...last.after.slice(offset + edit.before.length)];
    const merged: EditRecord = { line: last.line, before: last.before, after };
    return [...history.slice(0, -1), merged].filter((r) => r.before.join('\n') !== r.after.join('\n')).slice(-max);
  }
  return [...history, edit].slice(-max);
}

export interface NextEditPromptInput {
  path: string;
  languageId: string;
  edits: readonly EditRecord[];
  /** Lines of the region the model may rewrite. */
  windowLines: readonly string[];
  /** 0-based file line of windowLines[0]. */
  windowStart: number;
  /** Cursor position inside the window. */
  cursor: { line: number; character: number };
}

const SYSTEM = [
  'You predict the next edit a developer will make to their code.',
  'You get their most recent edits and a region of the file around the cursor (marked <|cursor|>).',
  'Rewrite the region, applying only the edit they are most likely to make next: for example, update other uses of something they just renamed or changed, continue a pattern they started, or fix code their change broke.',
  'Change as little as possible. If no further edit is clearly needed, return the region unchanged.',
  'Reply with the rewritten region in a single fenced code block, without the <|cursor|> marker, and nothing else.',
].join('\n');

export function buildNextEditMessages(input: NextEditPromptInput): ChatMessage[] {
  const edits = input.edits
    .map((e) =>
      [`@@ line ${e.line + 1} @@`, ...e.before.map((l) => `-${l}`), ...e.after.map((l) => `+${l}`)].join('\n')
    )
    .join('\n');
  const region = input.windowLines.map((line, i) =>
    i === input.cursor.line
      ? line.slice(0, input.cursor.character) + CURSOR_MARKER + line.slice(input.cursor.character)
      : line
  );
  const end = input.windowStart + input.windowLines.length;
  const user = [
    `File: ${input.path} (${input.languageId})`,
    '',
    'Recent edits, oldest first:',
    '```diff',
    edits,
    '```',
    '',
    `Region (lines ${input.windowStart + 1}-${end}):`,
    '```' + input.languageId,
    region.join('\n'),
    '```',
  ].join('\n');
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: user },
  ];
}

/** The code inside the reply's first fenced block, without the marker; undefined for prose. */
export function parseNextEditReply(raw: string): string[] | undefined {
  const text = stripThinking(raw);
  const fence = /```[^\n`]*\n([\s\S]*?)\n?```/.exec(text);
  const body = fence?.[1];
  if (body === undefined || !body.trim()) {
    return undefined;
  }
  return body.split(CURSOR_MARKER).join('').replace(/\r\n/g, '\n').split('\n');
}

/**
 * Turns the model's rewritten region into one hunk in file coordinates. Rejects suggestions
 * that are too large to trust, empty, or that simply undo the last edit.
 */
export function proposeHunk(
  windowLines: readonly string[],
  windowStart: number,
  rewritten: readonly string[],
  edits: readonly EditRecord[]
): NextEditHunk | undefined {
  // Models often drop or add a trailing blank line; ignore that difference.
  const trim = (lines: readonly string[]): string[] => {
    const out = [...lines];
    while (out.length > 0 && !out[out.length - 1].trim()) {
      out.pop();
    }
    return out;
  };
  const before = trim(windowLines);
  const after = trim(rewritten);
  const hunk = lineHunk(before, after);
  if (!hunk) {
    return undefined;
  }
  const removed = hunk.beforeEnd - hunk.start;
  const added = hunk.afterEnd - hunk.start;
  // A rewrite of most of the region is a hallucination, not a next edit.
  if (removed > 12 || added > 20 || (before.length > 6 && removed > before.length * 0.6)) {
    return undefined;
  }
  const newLines = after.slice(hunk.start, hunk.afterEnd);
  const oldLines = before.slice(hunk.start, hunk.beforeEnd);
  if (newLines.join('\n').trim() === oldLines.join('\n').trim()) {
    return undefined;
  }
  const last = edits[edits.length - 1];
  if (last && newLines.join('\n') === last.before.join('\n') && oldLines.join('\n') === last.after.join('\n')) {
    return undefined;
  }
  return { startLine: windowStart + hunk.start, endLine: windowStart + hunk.beforeEnd, newLines };
}
