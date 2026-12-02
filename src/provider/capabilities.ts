import { normalizeBaseUrl } from './openAiCompatibleClient';
import type { ServerEndpoint } from './types';

/**
 * What a local model can do, read from the server where possible.
 * This module must not import `vscode` so it can be unit tested in plain Node.
 */

/**
 * - native: the server parses tool calls (Ollama "tools" capability, LM Studio "tool_use").
 * - text: no native support advertised, but the server accepts `tools` and the model may write
 *   calls as text, which LocalHost AI can recover (LM Studio models without "tool_use").
 * - none: the server rejects tool requests for this model (Ollama without "tools").
 * - unknown: no information (custom servers, older Ollama).
 */
export type ToolSupport = 'native' | 'text' | 'none' | 'unknown';

export interface ModelCapabilities {
  /** False for embedding models, which cannot chat at all. */
  chat: boolean;
  tools: ToolSupport;
  vision: boolean;
  thinking: boolean;
  /** Fill-in-the-middle support (Ollama "insert"), used by inline completions. */
  fim: boolean;
  /** Trained / maximum context window. */
  maxContextLength?: number;
  /** Context window the server actually allocated (when the model is loaded). */
  loadedContextLength?: number;
  parameterSize?: string;
  quantization?: string;
  /** True when the model is currently loaded in memory (first reply will be fast). */
  loaded?: boolean;
  /** Where the information came from. */
  source: 'server' | 'name';
}

// ---------------------------------------------------------------------------------------------
// Name heuristics (custom servers, or when the server gives no data)

const EMBEDDING_NAME = /(embed|bge-|\bbge\b|e5-|gte-|minilm|nomic-bert|arctic-embed|rerank)/i;
const TOOL_FAMILIES =
  /(qwen2\.5|qwen-2\.5|qwen3|qwen\/qwen3|llama3\.[123]|llama-3\.[123]|mistral|mixtral|ministral|command-r|hermes|firefunction|granite3|granite-3|smollm2|phi-?4-mini|gpt-oss|devstral|glm-4|kimi|cogito|nemotron)/i;
const NO_TOOL_FAMILIES = /(gemma[23]|gemma-[23]|llava|codellama|deepseek-coder(?!-v2)|starcoder|phi3|phi-3|tinyllama|qwen2\.5vl|qwen2\.5-vl)/i;
const VISION_NAME = /(vl\b|-vl|vision|llava|gemma3|gemma-3|minicpm-v|moondream|pixtral)/i;
const THINKING_NAME = /(qwen3|deepseek-r1|qwq|reasoning|magistral|gpt-oss)/i;

export function isEmbeddingModelName(id: string): boolean {
  return EMBEDDING_NAME.test(id);
}

export function guessCapabilitiesFromName(id: string): ModelCapabilities {
  const chat = !isEmbeddingModelName(id);
  let tools: ToolSupport = 'unknown';
  if (!chat || NO_TOOL_FAMILIES.test(id)) {
    tools = 'none';
  } else if (TOOL_FAMILIES.test(id)) {
    tools = 'native';
  }
  return {
    chat,
    tools: chat ? tools : 'none',
    vision: chat && VISION_NAME.test(id),
    thinking: chat && THINKING_NAME.test(id),
    fim: chat && /(coder|starcoder|codestral|deepseek-coder)/i.test(id),
    source: 'name',
  };
}

// ---------------------------------------------------------------------------------------------
// Ollama

export interface OllamaTagInfo {
  digest?: string;
  parameterSize?: string;
  quantization?: string;
  maxContextLength?: number;
}

/** Parses `/api/tags` into per-model details keyed by model name. */
export function parseOllamaTags(payload: unknown): Map<string, OllamaTagInfo> {
  const result = new Map<string, OllamaTagInfo>();
  const models = (payload as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) {
    return result;
  }
  for (const raw of models) {
    const m = raw as {
      name?: string;
      model?: string;
      digest?: string;
      details?: { parameter_size?: string; quantization_level?: string; context_length?: number };
    };
    const name = m.name ?? m.model;
    if (!name) {
      continue;
    }
    result.set(name, {
      digest: m.digest,
      parameterSize: m.details?.parameter_size || undefined,
      quantization: m.details?.quantization_level || undefined,
      maxContextLength: typeof m.details?.context_length === 'number' ? m.details.context_length : undefined,
    });
  }
  return result;
}

/** Parses `/api/ps` into loaded model name -> allocated context length (0 when unknown). */
export function parseOllamaPs(payload: unknown): Map<string, number> {
  const result = new Map<string, number>();
  const models = (payload as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) {
    return result;
  }
  for (const raw of models) {
    const m = raw as { name?: string; model?: string; context_length?: number };
    const name = m.name ?? m.model;
    if (name) {
      result.set(name, typeof m.context_length === 'number' ? m.context_length : 0);
    }
  }
  return result;
}

/**
 * Builds capabilities from an Ollama `/api/show` response (Ollama 0.6+ reports `capabilities`).
 * Returns undefined when the response has no capability list (older servers).
 */
export function parseOllamaShowCapabilities(payload: unknown): Omit<ModelCapabilities, 'source'> | undefined {
  const caps = (payload as { capabilities?: unknown } | null)?.capabilities;
  if (!Array.isArray(caps)) {
    return undefined;
  }
  const set = new Set(caps.filter((c): c is string => typeof c === 'string'));
  const chat = set.has('completion');
  let maxContextLength: number | undefined;
  const info = (payload as { model_info?: Record<string, unknown> }).model_info;
  if (info && typeof info === 'object') {
    for (const [key, value] of Object.entries(info)) {
      if (key.endsWith('.context_length') && typeof value === 'number') {
        maxContextLength = value;
      }
    }
  }
  return {
    chat,
    tools: !chat ? 'none' : set.has('tools') ? 'native' : 'none',
    vision: set.has('vision'),
    thinking: set.has('thinking'),
    fim: set.has('insert'),
    maxContextLength,
  };
}

// ---------------------------------------------------------------------------------------------
// LM Studio

/** Parses LM Studio's `/api/v0/models` into capabilities keyed by model id. */
export function parseLmStudioModels(payload: unknown): Map<string, ModelCapabilities> {
  const result = new Map<string, ModelCapabilities>();
  const models = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(models)) {
    return result;
  }
  for (const raw of models) {
    const m = raw as {
      id?: string;
      type?: string;
      capabilities?: unknown;
      quantization?: string;
      state?: string;
      max_context_length?: number;
      loaded_context_length?: number;
    };
    if (!m.id) {
      continue;
    }
    const caps = Array.isArray(m.capabilities) ? m.capabilities : [];
    const chat = m.type !== 'embeddings';
    const guessed = guessCapabilitiesFromName(m.id);
    result.set(m.id, {
      chat,
      // LM Studio accepts `tools` for every LLM; without "tool_use" the model may still write
      // calls as text, which LocalHost AI recovers, so this is "text" rather than "none".
      tools: !chat ? 'none' : caps.includes('tool_use') ? 'native' : 'text',
      vision: m.type === 'vlm',
      thinking: chat && guessed.thinking,
      fim: chat && guessed.fim,
      maxContextLength: typeof m.max_context_length === 'number' ? m.max_context_length : undefined,
      loadedContextLength:
        m.state === 'loaded' && typeof m.loaded_context_length === 'number' ? m.loaded_context_length : undefined,
      quantization: m.quantization || undefined,
      loaded: m.state === 'loaded',
      source: 'server',
    });
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Fetching

async function getJson(url: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    return response.ok ? await response.json() : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function nativeRoot(baseUrl: string): string {
  return normalizeBaseUrl(baseUrl).replace(/\/v1$/i, '');
}

/** Cache of Ollama `/api/show` results keyed by model digest (show is the slow call). */
const ollamaShowCache = new Map<string, Omit<ModelCapabilities, 'source'> | null>();

/**
 * Reads capabilities for every listed model on one server. Models the server says nothing
 * about fall back to name heuristics. Never throws.
 */
export async function fetchServerCapabilities(
  endpoint: ServerEndpoint,
  modelIds: readonly string[],
  timeoutMs = 2500
): Promise<Map<string, ModelCapabilities>> {
  const result = new Map<string, ModelCapabilities>();
  for (const id of modelIds) {
    result.set(id, guessCapabilitiesFromName(id));
  }
  if (modelIds.length === 0 || endpoint.id === 'custom') {
    return result;
  }

  let root: string;
  try {
    root = nativeRoot(endpoint.baseUrl);
  } catch {
    return result;
  }

  if (endpoint.id === 'lmstudio') {
    const parsed = parseLmStudioModels(await getJson(`${root}/api/v0/models`, { method: 'GET' }, timeoutMs));
    for (const [id, caps] of parsed) {
      if (result.has(id)) {
        result.set(id, caps);
      }
    }
    return result;
  }

  // Ollama
  const [tagsPayload, psPayload] = await Promise.all([
    getJson(`${root}/api/tags`, { method: 'GET' }, timeoutMs),
    getJson(`${root}/api/ps`, { method: 'GET' }, timeoutMs),
  ]);
  const tags = parseOllamaTags(tagsPayload);
  const loaded = parseOllamaPs(psPayload);

  const queue = [...modelIds];
  const worker = async (): Promise<void> => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      const tag = tags.get(id);
      const cacheKey = tag?.digest ? `${id}@${tag.digest}` : undefined;
      let shown = cacheKey ? ollamaShowCache.get(cacheKey) : undefined;
      if (shown === undefined) {
        shown =
          parseOllamaShowCapabilities(
            await getJson(
              `${root}/api/show`,
              { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: id }) },
              timeoutMs
            )
          ) ?? null;
        if (cacheKey) {
          ollamaShowCache.set(cacheKey, shown);
        }
      }
      const base = shown ? { ...shown, source: 'server' as const } : guessCapabilitiesFromName(id);
      const loadedCtx = loaded.get(id);
      result.set(id, {
        ...base,
        maxContextLength: base.maxContextLength ?? tag?.maxContextLength,
        parameterSize: tag?.parameterSize,
        quantization: tag?.quantization,
        loaded: loaded.has(id),
        loadedContextLength: loadedCtx ? loadedCtx : undefined,
      });
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return result;
}

function formatTokens(n: number): string {
  return n >= 1024 ? `${Math.round(n / 1024)}K` : String(n);
}

/** Short labels for pickers, e.g. ["tools", "vision", "7.6B", "Q4_K_M", "32K ctx", "loaded"]. */
export function describeCapabilities(caps: ModelCapabilities): string[] {
  const labels: string[] = [];
  if (caps.tools === 'native') {
    labels.push('$(tools) tools');
  } else if (caps.tools === 'text') {
    labels.push('$(tools) tools (text)');
  } else if (caps.tools === 'none') {
    labels.push('no tools');
  }
  if (caps.vision) {
    labels.push('$(eye) vision');
  }
  if (caps.thinking) {
    labels.push('$(lightbulb) thinking');
  }
  if (caps.parameterSize) {
    labels.push(caps.parameterSize);
  }
  if (caps.quantization) {
    labels.push(caps.quantization);
  }
  const ctx = effectiveContextLength(caps);
  if (ctx) {
    labels.push(`${formatTokens(ctx)} ctx`);
  }
  if (caps.loaded) {
    labels.push('$(circle-filled) loaded');
  }
  return labels;
}

/** Context window to budget prompts against: what is allocated, else the model maximum. */
export function effectiveContextLength(caps: ModelCapabilities | undefined): number | undefined {
  return caps?.loadedContextLength ?? caps?.maxContextLength;
}

/**
 * Orders models for "use this one instead" suggestions in Agent mode: native tool support first,
 * then loaded models (no load delay), then coding models.
 */
export function rankToolModels<T extends { id: string; caps: ModelCapabilities }>(models: readonly T[]): T[] {
  const score = (m: T): number =>
    (m.caps.tools === 'native' ? 100 : m.caps.tools === 'text' ? 40 : m.caps.tools === 'unknown' ? 20 : -1000) +
    (m.caps.loaded ? 30 : 0) +
    (/coder|code/i.test(m.id) ? 10 : 0) +
    (m.caps.chat ? 0 : -1000);
  return [...models].filter((m) => score(m) > 0).sort((a, b) => score(b) - score(a));
}
