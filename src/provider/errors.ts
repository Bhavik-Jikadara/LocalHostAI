import type { ProviderId } from './types';

export type LocalHostAiErrorCode =
  | 'SERVER_OFFLINE'
  | 'NO_MODELS_FOUND'
  | 'MODEL_NOT_LOADED'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'INVALID_URL'
  | 'HTTP_ERROR'
  /** The model cannot use tools (function calling), so Agent mode cannot run. */
  | 'TOOLS_UNSUPPORTED'
  /** The model is not a chat model (e.g. an embedding model). */
  | 'NOT_A_CHAT_MODEL'
  /** The prompt is larger than the model's context window. */
  | 'CONTEXT_OVERFLOW'
  /** The server could not load the model (not enough RAM / VRAM). */
  | 'OUT_OF_MEMORY'
  /** The reply stopped at max_tokens, so it is incomplete. */
  | 'TRUNCATED'
  /** The action needs an open folder or workspace. */
  | 'NO_WORKSPACE';

export class LocalHostAiError extends Error {
  public readonly code: LocalHostAiErrorCode;
  public readonly providerId?: ProviderId;
  public readonly endpointUrl?: string;
  public readonly statusCode?: number;

  constructor(
    code: LocalHostAiErrorCode,
    message: string,
    options?: {
      providerId?: ProviderId;
      endpointUrl?: string;
      statusCode?: number;
      cause?: unknown;
    }
  ) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.name = 'LocalHostAiError';
    this.code = code;
    this.providerId = options?.providerId;
    this.endpointUrl = options?.endpointUrl;
    this.statusCode = options?.statusCode;
  }
}

/**
 * Extracts a concise error message from an OpenAI-compatible JSON or plain-text error body.
 */
export function extractServerErrorDetail(bodyText: string): string {
  const trimmed = bodyText.trim();
  if (!trimmed) {
    return '';
  }

  try {
    const parsed = JSON.parse(trimmed) as { error?: { message?: string } | string; message?: string };
    if (typeof parsed.error === 'string') {
      return parsed.error;
    }
    if (parsed.error && typeof parsed.error.message === 'string') {
      return parsed.error.message;
    }
    if (typeof parsed.message === 'string') {
      return parsed.message;
    }
  } catch {
    // Fall back to raw text when server did not return JSON.
  }

  return trimmed.slice(0, 300);
}

/**
 * Maps an HTTP error status and response body from Ollama, LM Studio, or custom servers
 * into a user-actionable LocalHostAiError.
 */
export function classifyHttpError(
  statusCode: number,
  bodyText: string,
  context: { providerId: ProviderId; label: string; endpointUrl: string; modelId?: string }
): LocalHostAiError {
  const detail = extractServerErrorDetail(bodyText);
  const lower = detail.toLowerCase();
  const modelName = context.modelId ? `'${context.modelId}'` : 'This model';
  const opts = { providerId: context.providerId, endpointUrl: context.endpointUrl, statusCode };

  if (/does not support tools|tools? (?:is|are) not supported|does not support (?:function|tool) call/i.test(detail)) {
    return new LocalHostAiError(
      'TOOLS_UNSUPPORTED',
      `${modelName} on ${context.label} does not support tool calling, which Agent mode needs.`,
      opts
    );
  }
  if (/does not support (?:chat|completion|generate)|is not a (?:chat|text generation) model|embedding model/i.test(detail)) {
    return new LocalHostAiError(
      'NOT_A_CHAT_MODEL',
      `${modelName} on ${context.label} is not a chat model (it may be an embedding model).`,
      opts
    );
  }
  if (/context (?:length|window|size)|n_ctx|too many tokens|maximum context|exceeds? the (?:available )?context|prompt is too long/i.test(detail)) {
    return new LocalHostAiError(
      'CONTEXT_OVERFLOW',
      `The conversation is too long for ${modelName}'s context window on ${context.label}. ${detail}`.trim(),
      opts
    );
  }
  if (/requires more system memory|out of memory|insufficient memory|cudaMalloc|failed to allocate|not enough (?:memory|ram|vram)/i.test(detail)) {
    return new LocalHostAiError(
      'OUT_OF_MEMORY',
      `${context.label} does not have enough memory to load ${modelName}. ${detail}`.trim(),
      opts
    );
  }

  const looksLikeMissingModel =
    lower.includes('no models loaded') ||
    lower.includes('model not loaded') ||
    lower.includes('model not found') ||
    (lower.includes('model') && lower.includes('not found')) ||
    (statusCode === 404 && Boolean(context.modelId));

  if (looksLikeMissingModel) {
    const modelLabel = context.modelId ? `'${context.modelId}'` : 'the requested model';
    return new LocalHostAiError(
      'MODEL_NOT_LOADED',
      `Model ${modelLabel} is not loaded or available on ${context.label}. ${detail || 'Load or pull the model and try again.'}`,
      {
        providerId: context.providerId,
        endpointUrl: context.endpointUrl,
        statusCode,
      }
    );
  }

  return new LocalHostAiError(
    'HTTP_ERROR',
    `${context.label} returned HTTP ${statusCode}${detail ? `: ${detail}` : '.'}`,
    {
      providerId: context.providerId,
      endpointUrl: context.endpointUrl,
      statusCode,
    }
  );
}

/**
 * Classifies fetch/network failures (offline server, timeout, or user cancellation).
 */
export function classifyNetworkError(
  err: unknown,
  context: {
    providerId: ProviderId;
    label: string;
    endpointUrl: string;
    timedOut: boolean;
    timeoutMs: number;
  }
): LocalHostAiError {
  if (err instanceof LocalHostAiError) {
    return err;
  }

  if (context.timedOut) {
    const seconds = Math.round(context.timeoutMs / 1000);
    return new LocalHostAiError(
      'TIMEOUT',
      `${context.label} (${context.endpointUrl}) sent nothing for ${seconds}s, so the request timed out.`,
      {
        providerId: context.providerId,
        endpointUrl: context.endpointUrl,
        cause: err,
      }
    );
  }

  if (err instanceof Error && err.name === 'AbortError') {
    return new LocalHostAiError('ABORTED', 'Request was cancelled.', {
      providerId: context.providerId,
      endpointUrl: context.endpointUrl,
      cause: err,
    });
  }

  return new LocalHostAiError(
    'SERVER_OFFLINE',
    `Cannot reach ${context.label} at ${context.endpointUrl}. Make sure the server is running.`,
    {
      providerId: context.providerId,
      endpointUrl: context.endpointUrl,
      cause: err,
    }
  );
}
