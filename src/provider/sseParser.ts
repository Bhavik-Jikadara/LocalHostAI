interface OpenAiStreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
    };
    text?: string | null;
  }>;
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

/**
 * Stateful line buffer for Server-Sent Events (SSE) payloads arriving across arbitrary byte chunks.
 */
export class SseLineDecoder {
  private buffer = '';
  private done = false;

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
        return tokens;
      }

      newlineIndex = this.buffer.indexOf('\n');
    }

    return tokens;
  }

  public flush(): string[] {
    if (this.done || !this.buffer.trim()) {
      this.buffer = '';
      return [];
    }

    const rawLine = this.buffer.replace(/\r$/, '');
    this.buffer = '';
    const token = this.processLine(rawLine);
    return token ? [token] : [];
  }

  public isDone(): boolean {
    return this.done;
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

    try {
      const parsed: unknown = JSON.parse(data);
      this.onPayload?.(parsed);
      return extractChunkText(parsed);
    } catch {
      // Ignore partial or non-JSON SSE control frames without breaking the stream.
      return '';
    }
  }
}

/**
 * Consumes a Fetch ReadableStream of SSE events, invoking onToken for each text delta.
 */
export async function parseSseStream(
  body: ReadableStream<Uint8Array>,
  onToken: (token: string) => void,
  signal?: AbortSignal,
  onPayload?: (payload: unknown) => void
): Promise<string> {
  const reader = body.getReader();
  const textDecoder = new TextDecoder('utf-8');
  const sseDecoder = new SseLineDecoder(onPayload);
  let fullText = '';

  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, { once: true });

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

      const chunkText = textDecoder.decode(value, { stream: true });
      const tokens = sseDecoder.push(chunkText);
      for (const token of tokens) {
        fullText += token;
        onToken(token);
      }

      if (sseDecoder.isDone()) {
        break;
      }
    }

    const remaining = textDecoder.decode();
    if (remaining) {
      for (const token of sseDecoder.push(remaining)) {
        fullText += token;
        onToken(token);
      }
    }

    for (const token of sseDecoder.flush()) {
      fullText += token;
      onToken(token);
    }

    return fullText;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try {
      await reader.cancel();
    } catch {
      // Reader may already be closed or errored.
    }
  }
}
