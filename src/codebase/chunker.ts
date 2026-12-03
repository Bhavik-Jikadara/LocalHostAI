/**
 * Splits source files into overlapping line windows for embedding, and does the vector math
 * for retrieval. Must not import `vscode` (unit tested).
 */

export interface Chunk {
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
  text: string;
}

export interface ChunkOptions {
  maxLines: number;
  overlap: number;
  maxChars: number;
}

export const DEFAULT_CHUNK_OPTIONS: ChunkOptions = { maxLines: 60, overlap: 8, maxChars: 2400 };

/**
 * Line windows of up to `maxLines` lines (and `maxChars` characters), overlapping by `overlap`
 * lines. A window ends at a blank line near its end when there is one, so chunks tend to hold
 * whole functions or paragraphs. Blank-only windows are dropped.
 */
export function chunkText(text: string, options: ChunkOptions = DEFAULT_CHUNK_OPTIONS): Chunk[] {
  const lines = text.split(/\r?\n/);
  const chunks: Chunk[] = [];
  let start = 0;
  while (start < lines.length) {
    let end = Math.min(lines.length, start + options.maxLines);
    // Respect the character limit (long lines).
    let chars = 0;
    for (let i = start; i < end; i++) {
      chars += lines[i].length + 1;
      if (chars > options.maxChars && i > start) {
        end = i;
        break;
      }
    }
    // Prefer to break at a blank line in the last third of the window.
    if (end < lines.length) {
      const floor = start + Math.floor((end - start) * 0.66);
      for (let i = end - 1; i > floor; i--) {
        if (!lines[i].trim()) {
          end = i + 1;
          break;
        }
      }
    }
    const body = lines.slice(start, end).join('\n');
    if (body.trim()) {
      chunks.push({ startLine: start + 1, endLine: end, text: body.slice(0, options.maxChars) });
    }
    if (end >= lines.length) {
      break;
    }
    start = Math.max(start + 1, end - options.overlap);
  }
  return chunks;
}

/** True for text that is not worth indexing: binary, minified, or generated. */
export function isIndexableText(text: string): boolean {
  if (!text.trim() || text.includes('\u0000')) {
    return false;
  }
  const lines = text.split('\n');
  const avg = text.length / Math.max(1, lines.length);
  return avg < 300;
}

/** The text actually embedded for a chunk: its path and lines help retrieval a lot. */
export function embeddingInput(path: string, chunk: Chunk): string {
  return `File: ${path} (lines ${chunk.startLine}-${chunk.endLine})\n${chunk.text}`;
}

export function normalize(vector: ArrayLike<number>): Float32Array {
  let norm = 0;
  for (let i = 0; i < vector.length; i++) {
    norm += vector[i] * vector[i];
  }
  const out = new Float32Array(vector.length);
  const inv = norm > 0 ? 1 / Math.sqrt(norm) : 0;
  for (let i = 0; i < vector.length; i++) {
    out[i] = vector[i] * inv;
  }
  return out;
}

/** Dot product of two normalized vectors (= cosine similarity). */
export function dot(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}

export function encodeVector(v: Float32Array): string {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64');
}

export function decodeVector(s: string): Float32Array {
  const bytes = Buffer.from(s, 'base64');
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}

export interface ScoredRange {
  path: string;
  startLine: number;
  endLine: number;
  score: number;
}

/**
 * Keeps the best `k` results, merging overlapping or adjacent ranges in the same file so the
 * model does not get the same lines twice.
 */
export function selectTop(results: readonly ScoredRange[], k: number, minScore = 0): ScoredRange[] {
  const sorted = [...results].filter((r) => r.score >= minScore).sort((a, b) => b.score - a.score);
  const picked: ScoredRange[] = [];
  for (const r of sorted) {
    const overlap = picked.find(
      (p) => p.path === r.path && r.startLine <= p.endLine + 1 && r.endLine >= p.startLine - 1
    );
    if (overlap) {
      overlap.startLine = Math.min(overlap.startLine, r.startLine);
      overlap.endLine = Math.max(overlap.endLine, r.endLine);
      continue;
    }
    if (picked.length >= k) {
      continue;
    }
    picked.push({ ...r });
  }
  return picked;
}

/** Ranks embedding model ids: known good code-retrieval models first. */
export function rankEmbeddingModels(ids: readonly string[]): string[] {
  const preference = [/nomic-embed/i, /bge-m3/i, /mxbai-embed/i, /snowflake-arctic-embed/i, /bge/i, /gte/i, /e5/i, /minilm/i];
  const rank = (id: string): number => {
    const i = preference.findIndex((p) => p.test(id));
    return i < 0 ? preference.length : i;
  };
  return [...ids].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/** Strips the `@codebase` mention from a prompt; returns undefined when it is absent. */
export function extractCodebaseQuery(text: string): string | undefined {
  if (!/(^|\s)@codebase\b/i.test(text)) {
    return undefined;
  }
  return text.replace(/(^|\s)@codebase\b/gi, ' ').replace(/\s+/g, ' ').trim();
}
