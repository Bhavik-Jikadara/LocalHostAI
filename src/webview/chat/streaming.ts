/**
 * Helpers for rendering a reply while it streams without re-rendering all of it every frame.
 * Pure (no DOM), so it is unit tested.
 */

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;

/**
 * Offset just past the last blank line that is outside code fences and `<think>` blocks.
 * Markdown before it is made of finished blocks, so it can be rendered once and kept while
 * the rest of the reply arrives. Returns 0 when there is no such line yet.
 */
export function stableMarkdownBoundary(source: string): number {
  let fence: string | undefined;
  let inThink = false;
  let boundary = 0;
  let pos = 0;
  const lines = source.split('\n');
  // The last line may still be growing, so it is never part of the stable prefix.
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i];
    pos += line.length + 1;
    if (fence) {
      const close = FENCE_CLOSE.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) {
        fence = undefined;
      }
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open && !inThink) {
      fence = open[1];
      continue;
    }
    const thinkOpen = line.lastIndexOf('<think>');
    const thinkClose = line.lastIndexOf('</think>');
    if (thinkOpen > thinkClose) {
      inThink = true;
    } else if (thinkClose >= 0) {
      inThink = false;
    }
    if (!inThink && line.trim() === '') {
      boundary = pos;
    }
  }
  return boundary;
}

/** Tracks which part of a streaming reply has already been rendered as finished blocks. */
export class StreamingMarkdownState {
  private stableSource = '';

  /**
   * Given the reply so far, returns newly finished source to render and append (if any) and the
   * unfinished tail to re-render. `reset` is true when the text no longer extends what was
   * rendered, so the caller must clear what it rendered before appending.
   */
  public next(source: string): { reset: boolean; append: string; tail: string } {
    const reset = !source.startsWith(this.stableSource);
    if (reset) {
      this.stableSource = '';
    }
    const boundary = stableMarkdownBoundary(source);
    let append = '';
    if (boundary > this.stableSource.length) {
      append = source.slice(this.stableSource.length, boundary);
      this.stableSource = source.slice(0, boundary);
    }
    return { reset, append, tail: source.slice(this.stableSource.length) };
  }
}
