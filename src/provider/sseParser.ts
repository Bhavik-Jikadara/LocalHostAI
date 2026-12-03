interface OpenAiStreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      /** LM Studio, vLLM, DeepSeek API: reasoning streamed apart from the answer. */
      reasoning_content?: string | null;
      /** Ollama's OpenAI endpoint and OpenRouter use `reasoning`. */
      reasoning?: string | null;
    };
    text?: string | null;
    finish_reason?: string | null;
  }>;
  error?: unknown;
}

/**
 * Extracts streamed text content from a parsed OpenAI chat/completion chunk.
 */
export function extractChunkText(payload: unknown): string {
  if (!payload || typeof payload !== 'object') {
    return '';
  }

  const chunk = payload as OpenAiStreamChunk;
  const firstChoice = chunk.choices?.[0];
  if (!firstChoice) {
    return '';
  }

  if (typeof firstChoice.delta?.content === 'string') {
    return firstChoice.delta.content;
  }

  if (typeof firstChoice.text === 'string') {
    return firstChoice.text;
  }

  return '';
}

/** Reasoning text from a chunk (`reasoning_content` or `reasoning`), or ''. */
export function extractChunkReasoning(payload: unknown): string {
  const delta = (payload as OpenAiStreamChunk | null)?.choices?.[0]?.delta;
  if (!delta) {
    return '';
  }
  if (typeof delta.reasoning_content === 'string') {
    return delta.reasoning_content;
  }
  if (typeof delta.reasoning === 'string') {
    return delta.reasoning;
  }
  return '';
}

/** Error message carried by an in-stream `{"error": ...}` event, or undefined. */
export function extractStreamError(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object' || !('error' in payload)) {
    return undefined;
  }
  const error = (payload as { error?: unknown }).error;
  if (!error) {
    return undefined;
  }
  if (typeof error === 'string') {
    return error;
  }
  if (typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return JSON.stringify(error);
}

/** Raised when the server sends an error event in the middle of a stream. */
/** Reads OpenAI-style `usage` from a response or stream chunk; undefined when absent. */
export function extractUsage(payload: unknown): { promptTokens: number; completionTokens: number } | undefined {
  if (!payload || typeof payload !== 'object') {
    return undefined;
  }
  const usage = (payload as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } }).usage;
  if (!usage || typeof usage !== 'object') {
    return undefined;
  }
  const prompt = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : undefined;
  const completion = typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0;
  if (prompt === undefined || !Number.isFinite(prompt) || prompt < 0) {
    return undefined;
  }
  return { promptTokens: prompt, completionTokens: Math.max(0, completion) };
}

export class StreamErrorEvent extends Error {
  constructor(public readonly detail: string) {
    super(detail);
    this.name = 'StreamErrorEvent';
  }
}

/**
 * Stateful line buffer for Server-Sent Events (SSE) payloads arriving across arbitrary byte chunks.
 * Reasoning deltas are wrapped in `<think>` tags so every consumer handles them like inline
 * reasoning from Qwen3 / DeepSeek-R1.
 */
export class SseLineDecoder {
  private buffer = '';
  private done = false;
  private inReasoning = false;
  private finishReason: string | undefined;

  /** @param onPayload Optional hook receiving every parsed JSON chunk (e.g. for tool calls). */
  constructor(private readonly onPayload?: (payload: unknown) => void) {}

  public push(chunk: string): string[] {
    if (this.done) {
      return [];
    }

    this.buffer += chunk;
    const tokens: string[] = [];

    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const rawLine = this.buffer.slice(0, newlineIndex).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newlineIndex + 1);

      const token = this.processLine(rawLine);
      if (token) {
        tokens.push(token);
      }
      if (this.done) {
        this.buffer = '';
        const close = this.closeReasoning();
        if (close) {
          tokens.push(close);
        }
        return tokens;
      }

      newlineIndex = this.buffer.indexOf('\n');
    }

    return tokens;
  }

  public flush(): string[] {
    const tokens: string[] = [];
    if (!this.done && this.buffer.trim()) {
      const rawLine = this.buffer.replace(/\r$/, '');
      const token = this.processLine(rawLine);
      if (token) {
        tokens.push(token);
      }
    }
    this.buffer = '';
    const close = this.closeReasoning();
    if (close) {
      tokens.push(close);
    }
    return tokens;
  }

  public isDone(): boolean {
    return this.done;
  }

  /** The last `finish_reason` the server reported (`stop`, `length`, `tool_calls`, ...). */
  public getFinishReason(): string | undefined {
    return this.finishReason;
  }

  private closeReasoning(): string {
    if (!this.inReasoning) {
      return '';
    }
    this.inReasoning = false;
    return '</think>\n\n';
  }

  private processLine(line: string): string {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(':')) {
      return '';
    }

    if (!trimmed.startsWith('data:')) {
      return '';
    }

    const data = trimmed.slice(5).trim();
    if (!data) {
      return '';
    }

    if (data === '[DONE]') {
      this.done = true;
      return '';
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      // Ignore partial or non-JSON SSE control frames without breaking the stream.
      return '';
    }

    const streamError = extractStreamError(parsed);
    if (streamError !== undefined) {
      throw new StreamErrorEvent(streamError);
    }

    this.onPayload?.(parsed);
    const reason = (parsed as OpenAiStreamChunk).choices?.[0]?.finish_reason;
    if (typeof reason === 'string' && reason) {
      this.finishReason = reason;
    }

    let out = '';
    const reasoning = extractChunkReasoning(parsed);
    if (reasoning) {
      if (!this.inReasoning) {
        this.inReasoning = true;
        out += '<think>';
      }
      out += reasoning;
    }
    const text = extractChunkText(parsed);
    if (text) {
      out += this.closeReasoning() + text;
    }
    return out;
  }
}

export interface SseStreamResult {
  text: string;
  finishReason?: string;
}

/**
 * Consumes a Fetch ReadableStream of SSE events, invoking onToken for each text delta.
 * `onActivity` fires on every received chunk (used to reset idle timeouts).
 */
export async function parseSseStreamDetailed(
  body: ReadableStream<Uint8Array>,
  onToken: (token: string) => void,
  signal?: AbortSignal,
  onPayload?: (payload: unknown) => void,
  onActivity?: () => void
): Promise<SseStreamResult> {
  const reader = body.getReader();
  const textDecoder = new TextDecoder('utf-8');
  const sseDecoder = new SseLineDecoder(onPayload);
  let fullText = '';

  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const emit = (tokens: string[]): void => {
    for (const token of tokens) {
      fullText += token;
      onToken(token);
    }
  };

  try {
    while (true) {
      if (signal?.aborted) {
        const abortErr = new Error('Stream aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const { value, done } = await reader.read();
      if (signal?.aborted) {
        const abortErr = new Error('Stream aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      if (done) {
        break;
      }
      onActivity?.();

      emit(sseDecoder.push(textDecoder.decode(value, { stream: true })));

      if (sseDecoder.isDone()) {
        break;
      }
    }

    const remaining = textDecoder.decode();
    if (remaining) {
      emit(sseDecoder.push(remaining));
    }
    emit(sseDecoder.flush());

    return { text: fullText, finishReason: sseDecoder.getFinishReason() };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try {
      await reader.cancel();
    } catch {
      // Reader may already be closed or errored.
    }
  }
}

/** Backwards-compatible wrapper that returns only the streamed text. */
export async function parseSseStream(
  body: ReadableStream<Uint8Array>,
  onToken: (token: string) => void,
  signal?: AbortSignal,
  onPayload?: (payload: unknown) => void,
  onActivity?: () => void
): Promise<string> {
  return (await parseSseStreamDetailed(body, onToken, signal, onPayload, onActivity)).text;
}
