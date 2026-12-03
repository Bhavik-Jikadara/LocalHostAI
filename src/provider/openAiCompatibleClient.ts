import { classifyHttpError, classifyNetworkError, LocalHostAiError } from './errors';
import { extractUsage, parseSseStreamDetailed, StreamErrorEvent } from './sseParser';
import { extractTextToolCalls, ToolCallAccumulator } from './toolCalls';
import type {
  ChatCompletionRequest,
  ChatMessage,
  ChatStreamResult,
  CompletionRequest,
  DiscoveredModel,
  ServerEndpoint,
  StreamCallbacks,
  TokenUsage,
} from './types';
import type { Logger } from '../utils/logger';
import { estimateTokenCount, reportRequest, type RequestKind } from '../usage/usageStats';

interface OpenAiModelsResponse {
  data?: Array<{ id?: string }>;
}

interface OpenAiCompletionResponse {
  choices?: Array<{
    text?: string;
    message?: { content?: string | null; tool_calls?: unknown };
    finish_reason?: string | null;
  }>;
}

/**
 * Normalizes and validates a user-configured OpenAI-compatible base URL.
 * Only http: and https: URLs are accepted.
 */
export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new LocalHostAiError('INVALID_URL', 'Server URL is empty.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new LocalHostAiError('INVALID_URL', `Invalid server URL: ${rawUrl}`, {
      endpointUrl: rawUrl,
      cause: err,
    });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new LocalHostAiError(
      'INVALID_URL',
      `Unsupported URL protocol '${parsed.protocol}' for ${rawUrl}. Only http and https are allowed.`,
      { endpointUrl: rawUrl }
    );
  }

  return trimmed;
}

/**
 * Unified OpenAI-compatible HTTP client used for Ollama, LM Studio, and custom local servers.
 * Uses Node's built-in fetch with AbortController timeouts and SSE streaming.
 */
export class OpenAiCompatibleClient {
  constructor(
    private readonly endpoint: ServerEndpoint,
    private readonly logger: Logger
  ) {}

  public async listModels(options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<DiscoveredModel[]> {
    const baseUrl = normalizeBaseUrl(this.endpoint.baseUrl);
    const url = `${baseUrl}/models`;
    const timeoutMs = options?.timeoutMs ?? 2000;

    return this.runWithTimeout(url, { method: 'GET' }, timeoutMs, options?.signal, async (response) => {
      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        throw classifyHttpError(response.status, bodyText, {
          providerId: this.endpoint.id,
          label: this.endpoint.label,
          endpointUrl: baseUrl,
        });
      }

      const payload = (await response.json()) as OpenAiModelsResponse;
      const rawModels = Array.isArray(payload.data) ? payload.data : [];

      return rawModels
        .map((entry) => entry.id?.trim())
        .filter((id): id is string => Boolean(id))
        .map((id) => ({
          id,
          providerId: this.endpoint.id,
          providerLabel: this.endpoint.label,
          baseUrl,
        }));
    });
  }

  public async streamChatCompletions(
    request: ChatCompletionRequest,
    callbacks: StreamCallbacks
  ): Promise<string> {
    return (await this.streamChat(request, callbacks)).content;
  }

  /**
   * Streams a chat completion and also collects any tool calls the model requests.
   * Text-encoded `<tool_call>` blocks (models without native tool support) are parsed too
   * when `tools` were offered.
   */
  public async streamChat(
    request: ChatCompletionRequest,
    callbacks: StreamCallbacks
  ): Promise<ChatStreamResult> {
    return this.measured(
      'chat',
      request.model,
      () => this.streamChatInner(request, callbacks),
      (result) => ({
        promptTokens:
          result.usage?.promptTokens ??
          request.messages.reduce((n, m) => n + estimateTokenCount(m.content) + (m.images?.length ?? 0) * 768, 0),
        completionTokens: result.usage?.completionTokens ?? estimateTokenCount(result.content),
        estimated: !result.usage,
      })
    );
  }

  private async streamChatInner(
    request: ChatCompletionRequest,
    callbacks: StreamCallbacks
  ): Promise<ChatStreamResult> {
    const baseUrl = normalizeBaseUrl(this.endpoint.baseUrl);
    const url = `${baseUrl}/chat/completions`;
    const timeoutMs = request.timeoutMs ?? 60000;
    const hasTools = Boolean(request.tools && request.tools.length > 0);

    this.logger.debug(
      `POST ${url} (model=${request.model}, messages=${request.messages.length}, tools=${request.tools?.length ?? 0})`
    );

    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages.map(serializeMessage),
      temperature: request.temperature,
      max_tokens: request.maxTokens,
      stream: true,
    };
    // Ollama and LM Studio report token usage in the last chunk when asked; other servers may
    // reject unknown fields, so only ask the ones known to support it.
    if (this.endpoint.id !== 'custom') {
      body.stream_options = { include_usage: true };
    }
    if (hasTools) {
      body.tools = request.tools;
      body.tool_choice = request.toolChoice ?? 'auto';
    }

    return this.runWithTimeout(
      url,
      {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify(body),
      },
      timeoutMs,
      request.signal,
      async (response, signal, touch) => {
        if (!response.ok) {
          const bodyText = await response.text().catch(() => '');
          throw classifyHttpError(response.status, bodyText, {
            providerId: this.endpoint.id,
            label: this.endpoint.label,
            endpointUrl: baseUrl,
            modelId: request.model,
          });
        }

        const accumulator = new ToolCallAccumulator();
        let usage: TokenUsage | undefined;
        const onPayload = (payload: unknown): void => {
          accumulator.push(payload);
          usage = extractUsage(payload) ?? usage;
        };
        let content: string;
        let finishReason: string | undefined;
        if (!response.body) {
          const fallback = (await response.json().catch(() => null)) as OpenAiCompletionResponse | null;
          content = fallback?.choices?.[0]?.message?.content ?? '';
          finishReason = fallback?.choices?.[0]?.finish_reason ?? undefined;
          onPayload(fallback);
          if (content) {
            callbacks.onToken(content);
          }
        } else {
          try {
            const streamed = await parseSseStreamDetailed(
              response.body,
              callbacks.onToken,
              signal,
              onPayload,
              touch
            );
            content = streamed.text;
            finishReason = streamed.finishReason;
          } catch (err) {
            if (err instanceof StreamErrorEvent) {
              const classified = classifyHttpError(500, JSON.stringify({ error: { message: err.detail } }), {
                providerId: this.endpoint.id,
                label: this.endpoint.label,
                endpointUrl: baseUrl,
                modelId: request.model,
              });
              throw classified.code === 'HTTP_ERROR'
                ? new LocalHostAiError('HTTP_ERROR', `${this.endpoint.label} stopped with an error: ${err.detail}`, {
                    providerId: this.endpoint.id,
                    endpointUrl: baseUrl,
                  })
                : classified;
            }
            throw err;
          }
        }

        let toolCalls = accumulator.result();
        if (hasTools && toolCalls.length === 0) {
          const names = new Set((request.tools ?? []).map((t) => t.function.name));
          const parsed = extractTextToolCalls(content, names);
          content = parsed.text;
          toolCalls = parsed.toolCalls;
        }
        return { content, toolCalls, finishReason, truncated: finishReason === 'length', usage };
      }
    );
  }

  /**
   * Sends a Fill-In-The-Middle (FIM) completion request to /completions.
   * Used by the inline completion provider for low-latency cursor completions.
   */
  public async completeFim(request: CompletionRequest): Promise<string> {
    return this.measured(
      'completion',
      request.model,
      () => this.completeFimInner(request),
      (text) => ({
        promptTokens: estimateTokenCount(request.prompt + (request.suffix ?? '')),
        completionTokens: estimateTokenCount(text),
        estimated: true,
      })
    );
  }

  private async completeFimInner(request: CompletionRequest): Promise<string> {
    const baseUrl = normalizeBaseUrl(this.endpoint.baseUrl);
    const url = `${baseUrl}/completions`;
    const timeoutMs = request.timeoutMs ?? 15000;

    this.logger.debug(`POST ${url} (model=${request.model}, maxTokens=${request.maxTokens})`);

    const body: Record<string, unknown> = {
      model: request.model,
      prompt: request.prompt,
      temperature: request.temperature,
      max_tokens: request.maxTokens,
      stream: false,
    };
    if (request.suffix !== undefined) {
      body.suffix = request.suffix;
    }
    if (request.stop && request.stop.length > 0) {
      body.stop = request.stop;
    }

    return this.runWithTimeout(
      url,
      {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify(body),
      },
      timeoutMs,
      request.signal,
      async (response) => {
        if (!response.ok) {
          const bodyText = await response.text().catch(() => '');
          throw classifyHttpError(response.status, bodyText, {
            providerId: this.endpoint.id,
            label: this.endpoint.label,
            endpointUrl: baseUrl,
            modelId: request.model,
          });
        }

        const payload = (await response.json()) as OpenAiCompletionResponse;
        return payload.choices?.[0]?.text ?? '';
      }
    );
  }

  /**
   * Embeds a batch of texts with an OpenAI-compatible /embeddings endpoint (Ollama, LM Studio,
   * llama.cpp, vLLM). Returns one vector per input, in input order.
   */
  public async embed(
    model: string,
    inputs: readonly string[],
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<number[][]> {
    return this.measured(
      'embedding',
      model,
      () => this.embedInner(model, inputs, options),
      () => ({ promptTokens: inputs.reduce((n, t) => n + estimateTokenCount(t), 0), completionTokens: 0, estimated: true })
    );
  }

  private async embedInner(
    model: string,
    inputs: readonly string[],
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<number[][]> {
    const baseUrl = normalizeBaseUrl(this.endpoint.baseUrl);
    const url = `${baseUrl}/embeddings`;
    return this.runWithTimeout(
      url,
      { method: 'POST', headers: this.buildHeaders(), body: JSON.stringify({ model, input: inputs }) },
      options?.timeoutMs ?? 120000,
      options?.signal,
      async (response) => {
        if (!response.ok) {
          const bodyText = await response.text().catch(() => '');
          throw classifyHttpError(response.status, bodyText, {
            providerId: this.endpoint.id,
            label: this.endpoint.label,
            endpointUrl: baseUrl,
            modelId: model,
          });
        }
        const payload = (await response.json()) as { data?: Array<{ index?: number; embedding?: unknown }> };
        const data = Array.isArray(payload.data) ? payload.data : [];
        const vectors: number[][] = new Array(inputs.length);
        data.forEach((item, position) => {
          const index = typeof item.index === 'number' ? item.index : position;
          if (Array.isArray(item.embedding)) {
            vectors[index] = item.embedding as number[];
          }
        });
        // Note: `some` skips array holes, so check every index explicitly.
        let missing = false;
        for (let i = 0; i < inputs.length; i++) {
          missing ||= !vectors[i] || vectors[i].length === 0;
        }
        if (missing) {
          throw new LocalHostAiError(
            'HTTP_ERROR',
            `${this.endpoint.label} returned ${data.length} embedding(s) for ${inputs.length} input(s) from '${model}'.`,
            { providerId: this.endpoint.id, endpointUrl: baseUrl }
          );
        }
        return vectors;
      }
    );
  }

  /** Runs a request and reports it to the local usage statistics (never sent anywhere). */
  private async measured<T>(
    kind: RequestKind,
    model: string,
    run: () => Promise<T>,
    tokens: (result: T) => { promptTokens: number; completionTokens: number; estimated: boolean }
  ): Promise<T> {
    const started = Date.now();
    const label = `${this.endpoint.label}: ${model}`;
    try {
      const result = await run();
      reportRequest({ kind, model: label, ...tokens(result), durationMs: Date.now() - started, ok: true });
      return result;
    } catch (err) {
      if (!(err instanceof LocalHostAiError && err.code === 'ABORTED')) {
        reportRequest({ kind, model: label, promptTokens: 0, completionTokens: 0, estimated: true, durationMs: Date.now() - started, ok: false });
      }
      throw err;
    }
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.endpoint.apiKey?.trim()) {
      headers.Authorization = `Bearer ${this.endpoint.apiKey.trim()}`;
    }
    return headers;
  }

  private async runWithTimeout<T>(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    externalSignal: AbortSignal | undefined,
    handler: (response: Response, signal: AbortSignal, touch: () => void) => Promise<T>
  ): Promise<T> {
    if (externalSignal?.aborted) {
      throw new LocalHostAiError('ABORTED', 'Request was cancelled.', {
        providerId: this.endpoint.id,
        endpointUrl: this.endpoint.baseUrl,
      });
    }

    const controller = new AbortController();
    let timedOut = false;

    // The timeout is an idle timeout: it covers the wait for the response headers and every gap
    // between streamed chunks, never the total length of a long answer.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const touch = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    };
    touch();

    const onExternalAbort = (): void => {
      controller.abort();
    };
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const response = await fetch(url, {
        ...init,
        headers: {
          ...this.buildHeaders(),
          ...(init.headers as Record<string, string> | undefined),
        },
        signal: controller.signal,
      });
      touch();
      return await handler(response, controller.signal, touch);
    } catch (err) {
      throw classifyNetworkError(err, {
        providerId: this.endpoint.id,
        label: this.endpoint.label,
        endpointUrl: this.endpoint.baseUrl,
        timedOut,
        timeoutMs,
      });
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }
}

/** Omits optional fields servers may reject when empty (e.g. `tool_calls: []`). */
function serializeMessage(message: ChatMessage): Record<string, unknown> {
  const out: Record<string, unknown> = { role: message.role, content: message.content };
  if (message.images && message.images.length > 0) {
    // OpenAI vision format, accepted by Ollama, LM Studio, llama.cpp and vLLM.
    out.content = [
      { type: 'text', text: message.content },
      ...message.images.map((url) => ({ type: 'image_url', image_url: { url } })),
    ];
  }
  if (message.tool_calls && message.tool_calls.length > 0) {
    out.tool_calls = message.tool_calls;
  }
  if (message.tool_call_id) {
    out.tool_call_id = message.tool_call_id;
  }
  return out;
}
