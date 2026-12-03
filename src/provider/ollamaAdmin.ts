import { LocalHostAiError } from './errors';
import { toNativeRoot } from './modelInfo';

/**
 * Model management through Ollama's native API: pull (download), load and unload.
 * Must not import `vscode` (unit tested against a mock server).
 */

/** Popular models offered when pulling, with what they are good for. */
export const SUGGESTED_MODELS: ReadonlyArray<{ name: string; detail: string }> = [
  { name: 'qwen2.5-coder:7b', detail: 'Coding chat and Agent mode (tools), ~4.7 GB' },
  { name: 'qwen3:8b', detail: 'General chat with thinking and tools, ~5.2 GB' },
  { name: 'qwen2.5-coder:1.5b', detail: 'Fast inline completions (fill-in-the-middle), ~1 GB' },
  { name: 'gemma3:4b', detail: 'Vision: understands pasted images, ~3.3 GB' },
  { name: 'qwen2.5vl:7b', detail: 'Vision: screenshots and diagrams, ~6 GB' },
  { name: 'nomic-embed-text', detail: 'Embeddings for @codebase search, ~270 MB' },
  { name: 'deepseek-r1:8b', detail: 'Reasoning, ~5.2 GB' },
  { name: 'llama3.2:3b', detail: 'Small general model with tools, ~2 GB' },
];

/** Ollama model references: "name", "name:tag", "namespace/name:tag", "hf.co/user/repo:quant". */
export function isValidModelName(name: string): boolean {
  return name.length > 0 && name.length <= 200 && /^[a-z0-9][a-z0-9._\-/:]*$/i.test(name) && !name.includes('..');
}

export interface PullProgress {
  status: string;
  /** 0–100 when the current layer's size is known. */
  percent?: number;
  done: boolean;
}

/** Parses one NDJSON line of `/api/pull` output. Throws on an `error` line. */
export function parsePullLine(line: string): PullProgress | undefined {
  const trimmed = line.trim();
  if (!trimmed) {
    return undefined;
  }
  let data: { status?: unknown; total?: unknown; completed?: unknown; error?: unknown };
  try {
    data = JSON.parse(trimmed) as typeof data;
  } catch {
    return undefined;
  }
  if (typeof data.error === 'string') {
    throw new LocalHostAiError('HTTP_ERROR', `Ollama: ${data.error}`);
  }
  const status = typeof data.status === 'string' ? data.status : '';
  const total = typeof data.total === 'number' ? data.total : 0;
  const completed = typeof data.completed === 'number' ? data.completed : 0;
  return {
    status,
    percent: total > 0 ? Math.min(100, Math.floor((completed / total) * 100)) : undefined,
    done: status === 'success',
  };
}

/** Downloads a model, reporting progress. Resolves when Ollama reports success. */
export async function pullOllamaModel(
  baseUrl: string,
  name: string,
  onProgress: (p: PullProgress) => void,
  signal?: AbortSignal
): Promise<void> {
  if (!isValidModelName(name)) {
    throw new LocalHostAiError('INVALID_URL', `"${name}" is not a valid model name.`);
  }
  const response = await request(`${toNativeRoot(baseUrl)}/api/pull`, { model: name, stream: true }, signal);
  if (!response.body) {
    throw new LocalHostAiError('HTTP_ERROR', 'Ollama sent no pull progress.');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let succeeded = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        const p = parsePullLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        if (p) {
          succeeded ||= p.done;
          onProgress(p);
        }
        nl = buffer.indexOf('\n');
      }
    }
    const last = parsePullLine(buffer + decoder.decode());
    if (last) {
      succeeded ||= last.done;
      onProgress(last);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (!succeeded) {
    throw new LocalHostAiError('HTTP_ERROR', `Ollama stopped before ${name} finished downloading.`);
  }
}

/** Loads a model into memory and keeps it there for `keepAlive` (e.g. "30m", or -1 for always). */
export async function loadOllamaModel(baseUrl: string, name: string, keepAlive: string | number = '30m', signal?: AbortSignal): Promise<void> {
  const response = await request(`${toNativeRoot(baseUrl)}/api/generate`, { model: name, keep_alive: keepAlive }, signal);
  await response.text().catch(() => '');
}

/** Frees the memory a loaded model uses. */
export async function unloadOllamaModel(baseUrl: string, name: string, signal?: AbortSignal): Promise<void> {
  const response = await request(`${toNativeRoot(baseUrl)}/api/generate`, { model: name, keep_alive: 0 }, signal);
  await response.text().catch(() => '');
}

async function request(url: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (signal?.aborted) {
      throw new LocalHostAiError('ABORTED', 'Cancelled.');
    }
    throw new LocalHostAiError('SERVER_OFFLINE', `Could not reach Ollama at ${url}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    let message = text;
    try {
      message = (JSON.parse(text) as { error?: string }).error ?? text;
    } catch {
      // Plain-text error.
    }
    throw new LocalHostAiError('HTTP_ERROR', `Ollama returned ${response.status}: ${message || response.statusText}`);
  }
  return response;
}
