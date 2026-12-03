import { normalizeBaseUrl } from './openAiCompatibleClient';

/**
 * Detects a model's usable context window through each server's native (non-OpenAI) API.
 * This module must not import `vscode` so it can be unit tested in plain Node.
 */

/** Strips a trailing `/v1` so native endpoints such as `/api/show` can be reached. */
export function toNativeRoot(baseUrl: string): string {
  return normalizeBaseUrl(baseUrl).replace(/\/v1$/i, '');
}

/**
 * Reads the context length from an Ollama `/api/show` response.
 * A configured `num_ctx` parameter wins over the architecture's trained maximum,
 * because it is what the server actually allocates.
 */
export function parseOllamaContextLength(payload: unknown): number | undefined {
  if (!payload || typeof payload !== 'object') {
    return undefined;
  }
  const data = payload as { parameters?: unknown; model_info?: Record<string, unknown> };

  if (typeof data.parameters === 'string') {
    const numCtx = data.parameters.match(/^\s*num_ctx\s+(\d+)/m);
    if (numCtx) {
      return positiveInt(Number(numCtx[1]));
    }
  }

  const info = data.model_info;
  if (info && typeof info === 'object') {
    for (const [key, value] of Object.entries(info)) {
      if (key.endsWith('.context_length') && typeof value === 'number') {
        return positiveInt(value);
      }
    }
  }
  return undefined;
}

/**
 * Reads the context length from an LM Studio `/api/v0/models/{id}` response,
 * preferring the context the model was actually loaded with.
 */
export function parseLmStudioContextLength(payload: unknown): number | undefined {
  if (!payload || typeof payload !== 'object') {
    return undefined;
  }
  const data = payload as { loaded_context_length?: unknown; max_context_length?: unknown };
  if (typeof data.loaded_context_length === 'number') {
    return positiveInt(data.loaded_context_length);
  }
  if (typeof data.max_context_length === 'number') {
    return positiveInt(data.max_context_length);
  }
  return undefined;
}

function positiveInt(value: number): number | undefined {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}
