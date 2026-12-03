/**
 * Finds where a snippet now lives in a document that changed after the edit was generated.
 * Returns the start offset of the occurrence closest to `hintOffset`, or undefined when the
 * snippet is gone. Must not import `vscode` (unit tested).
 */
export function relocateSnippet(documentText: string, snippet: string, hintOffset: number): number | undefined {
  if (!snippet) {
    return undefined;
  }
  let best: number | undefined;
  let from = 0;
  while (true) {
    const index = documentText.indexOf(snippet, from);
    if (index === -1) {
      break;
    }
    if (best === undefined || Math.abs(index - hintOffset) < Math.abs(best - hintOffset)) {
      best = index;
    }
    from = index + 1;
  }
  return best;
}
