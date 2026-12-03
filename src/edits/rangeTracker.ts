/**
 * Keeps an offset range pointing at the same text while the document is edited elsewhere.
 * Pure (no vscode), so it is unit tested.
 */

/** One edit, as in `TextDocumentContentChangeEvent`: offsets are in the text before the edit. */
export interface OffsetChange {
  rangeOffset: number;
  rangeLength: number;
  text: string;
}

export interface OffsetRange {
  start: number;
  end: number;
}

/**
 * Applies document edits to a range. Edits before it shift it, edits after it leave it alone,
 * and an edit that overlaps it (or inserts inside it) invalidates it: returns undefined.
 * Text inserted exactly at the start goes before the range; at the end, after it.
 */
export function shiftRange(range: OffsetRange, changes: readonly OffsetChange[]): OffsetRange | undefined {
  // VS Code reports a multi-cursor edit's changes against the same original text; applying them
  // from the end of the document backwards keeps every offset valid.
  const ordered = [...changes].sort((a, b) => b.rangeOffset - a.rangeOffset);
  let { start, end } = range;
  for (const change of ordered) {
    const changeEnd = change.rangeOffset + change.rangeLength;
    const delta = change.text.length - change.rangeLength;
    if (changeEnd <= start) {
      start += delta;
      end += delta;
    } else if (change.rangeOffset < end) {
      return undefined;
    }
  }
  return { start, end };
}
