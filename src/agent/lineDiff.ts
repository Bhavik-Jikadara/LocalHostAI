/**
 * Minimal line-based unified diff for showing proposed agent edits inside the chat.
 * This module must not import `vscode` so it can be unit tested in plain Node.
 */

const MAX_LCS_CELLS = 4_000_000;

type Op = { kind: ' ' | '-' | '+'; line: string };

function splitLines(text: string): string[] {
  if (text === '') {
    return [];
  }
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function diffOps(a: string[], b: string[]): Op[] | undefined {
  // Trim common prefix/suffix to keep the LCS table small.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  if ((midA.length + 1) * (midB.length + 1) > MAX_LCS_CELLS) {
    return undefined;
  }

  const n = midA.length;
  const m = midB.length;
  const table: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i][j] = midA[i] === midB[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }

  const ops: Op[] = a.slice(0, start).map((line) => ({ kind: ' ' as const, line }));
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (midA[i] === midB[j]) {
      ops.push({ kind: ' ', line: midA[i] });
      i++;
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      ops.push({ kind: '-', line: midA[i++] });
    } else {
      ops.push({ kind: '+', line: midB[j++] });
    }
  }
  while (i < n) {
    ops.push({ kind: '-', line: midA[i++] });
  }
  while (j < m) {
    ops.push({ kind: '+', line: midB[j++] });
  }
  for (const line of a.slice(endA)) {
    ops.push({ kind: ' ', line });
  }
  return ops;
}

/**
 * Returns a unified diff (hunks only, no file headers) with `context` lines around changes,
 * or a short note when the files are too large to diff in the chat.
 */
export function unifiedLineDiff(before: string, after: string, context = 3, maxLines = 400): string {
  const a = splitLines(before);
  const b = splitLines(after);
  const ops = diffOps(a, b);
  if (!ops) {
    return `(diff too large to show inline: ${a.length} → ${b.length} lines; use "Open Diff")`;
  }

  const changed = ops.map((op) => op.kind !== ' ');
  if (!changed.some(Boolean)) {
    return '(no changes)';
  }

  const out: string[] = [];
  let aLine = 1;
  let bLine = 1;
  let idx = 0;
  while (idx < ops.length) {
    if (!changed[idx]) {
      aLine++;
      bLine++;
      idx++;
      continue;
    }
    // Build one hunk spanning nearby changes.
    const hunkStart = Math.max(0, idx - context);
    let hunkEnd = idx;
    let lastChange = idx;
    while (hunkEnd < ops.length && hunkEnd - lastChange <= context * 2) {
      if (changed[hunkEnd]) {
        lastChange = hunkEnd;
      }
      hunkEnd++;
    }
    hunkEnd = Math.min(ops.length, lastChange + context + 1);

    const lead = idx - hunkStart;
    const startA = aLine - lead;
    const startB = bLine - lead;
    const body: string[] = [];
    let countA = 0;
    let countB = 0;
    for (let k = hunkStart; k < hunkEnd; k++) {
      const op = ops[k];
      body.push(`${op.kind}${op.line}`);
      if (op.kind !== '+') {
        countA++;
      }
      if (op.kind !== '-') {
        countB++;
      }
    }
    out.push(`@@ -${startA},${countA} +${startB},${countB} @@`, ...body);

    for (let k = idx; k < hunkEnd; k++) {
      if (ops[k].kind !== '+') {
        aLine++;
      }
      if (ops[k].kind !== '-') {
        bLine++;
      }
    }
    idx = hunkEnd;
    if (out.length > maxLines) {
      out.length = maxLines;
      out.push('... (diff truncated)');
      break;
    }
  }
  return out.join('\n');
}
