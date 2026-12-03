import type { ToolCall } from './types';

/**
 * Accumulates OpenAI-style streamed `delta.tool_calls` fragments into complete tool calls.
 * Handles servers that stream arguments piecewise (LM Studio, vLLM) and servers that send each
 * call whole in one chunk, possibly without `index` (Ollama).
 * This module must not import `vscode` so it can be unit tested in plain Node.
 */
export class ToolCallAccumulator {
  private readonly calls: Array<{ id: string; name: string; args: string }> = [];
  private readonly slotByIndex = new Map<number, number>();
  private generatedIds = 0;

  public push(payload: unknown): void {
    const choice = (payload as { choices?: Array<Record<string, unknown>> } | null)?.choices?.[0];
    if (!choice) {
      return;
    }
    const delta = (choice.delta ?? choice.message) as { tool_calls?: unknown } | undefined;
    const fragments = delta?.tool_calls;
    if (!Array.isArray(fragments)) {
      return;
    }

    fragments.forEach((raw, position) => {
      const frag = raw as {
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: unknown };
      };
      const index = typeof frag.index === 'number' ? frag.index : position;
      let slot = this.slotByIndex.get(index);
      const existing = slot === undefined ? undefined : this.calls[slot];

      // A new id at an index we already filled means a new call (Ollama sends whole calls).
      if (existing === undefined || (frag.id && existing.id && frag.id !== existing.id && existing.name)) {
        slot = this.calls.length;
        this.calls.push({ id: frag.id ?? '', name: '', args: '' });
        this.slotByIndex.set(index, slot);
      }

      const call = this.calls[slot as number];
      if (frag.id && !call.id) {
        call.id = frag.id;
      }
      const name = frag.function?.name;
      // Most servers send the name once; some repeat it in every delta. Append only real pieces.
      if (name && name !== call.name) {
        call.name = call.name && !name.startsWith(call.name) ? call.name + name : name;
      }
      const args = frag.function?.arguments;
      if (typeof args === 'string') {
        call.args += args;
      } else if (args && typeof args === 'object') {
        call.args += JSON.stringify(args);
      }
    });
  }

  public result(): ToolCall[] {
    return this.calls
      .filter((c) => c.name)
      .map((c) => ({
        id: c.id || `call_${++this.generatedIds}`,
        type: 'function' as const,
        function: { name: c.name, arguments: c.args || '{}' },
      }));
  }
}

/**
 * Many local models (or their chat templates) do not return native tool calls and instead write
 * the call as text. Recognized forms, accepted only for tool names in `knownNames`:
 *   <tool_call>{"name": ..., "arguments": {...}}</tool_call>   (Qwen / Hermes)
 *   <tools>{...}</tools>, <function_call>{...}</function_call>   (LM Studio, others)
 *   a fenced ```json block, or the whole reply as a bare JSON object or array.
 * Returns the remaining text with the recognized calls removed.
 */
export function extractTextToolCalls(
  content: string,
  knownNames?: ReadonlySet<string>
): { text: string; toolCalls: ToolCall[] } {
  const toolCalls: ToolCall[] = [];
  const accept = (body: string): boolean => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.trim());
    } catch {
      return false;
    }
    const candidates = Array.isArray(parsed) ? parsed : [parsed];
    const calls: ToolCall[] = [];
    for (const candidate of candidates) {
      const call = toToolCall(candidate, knownNames, toolCalls.length + calls.length + 1);
      if (!call) {
        return false;
      }
      calls.push(call);
    }
    toolCalls.push(...calls);
    return calls.length > 0;
  };

  let text = content.replace(
    /<(tool_call|tools|function_call|tool)>\s*([\s\S]*?)\s*<\/\1>/g,
    (whole, _tag: string, body: string) => (accept(body) ? '' : whole)
  );
  if (toolCalls.length === 0) {
    text = text.replace(/```(?:json)?[^\S\r\n]*\r?\n([\s\S]*?)\r?\n?```/g, (whole, body: string) =>
      accept(body) ? '' : whole
    );
  }
  if (toolCalls.length === 0) {
    const trimmed = text.trim();
    if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && accept(trimmed)) {
      text = '';
    }
  }
  return toolCalls.length > 0 ? { text: text.trim(), toolCalls } : { text: content, toolCalls };
}

function toToolCall(value: unknown, knownNames: ReadonlySet<string> | undefined, n: number): ToolCall | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const obj = value as { name?: unknown; arguments?: unknown; parameters?: unknown; function?: unknown };
  const fn = obj.function && typeof obj.function === 'object' ? (obj.function as typeof obj) : obj;
  if (typeof fn.name !== 'string' || (knownNames && !knownNames.has(fn.name))) {
    return undefined;
  }
  const args = fn.arguments ?? fn.parameters ?? {};
  return {
    id: `call_text_${n}`,
    type: 'function',
    function: { name: fn.name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
  };
}

/** Parses tool call arguments, tolerating empty strings and fenced JSON from small models. */
export function parseToolArguments(raw: string): Record<string, unknown> {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
  if (!trimmed) {
    return {};
  }
  const parsed: unknown = JSON.parse(trimmed);
  if (typeof parsed === 'string') {
    return parseToolArguments(parsed);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Tool arguments must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Streams reply text while holding back anything that may be a tool call written as text
 * (`<tool_call>`, a ```json block, a reply that is bare JSON), so callers never show raw
 * tool-call markup. After the stream, `finish()` returns the rest of the cleaned final text.
 */
export class TextToolCallGuard {
  private received = '';
  private emitted = '';
  private held = false;

  /** Feeds a streamed token; returns the text that is safe to show now. */
  public push(token: string): string {
    this.received += token;
    if (this.held) {
      return '';
    }
    if (/<(tool_call|tools|function_call|tool)>|```(json)?\s*[{[]/.test(this.received) || /^\s*[{[]/.test(this.received)) {
      this.held = true;
      return '';
    }
    // Keep back a possible start of markup at the very end ("<tool", "```").
    let safe = this.received.length;
    const tail = this.received.slice(-16);
    const cut = Math.max(tail.lastIndexOf('<'), tail.lastIndexOf('`'));
    if (cut >= 0) {
      safe = this.received.length - tail.length + cut;
    }
    if (safe <= this.emitted.length) {
      return '';
    }
    const out = this.received.slice(this.emitted.length, safe);
    this.emitted += out;
    return out;
  }

  /** Given the final text (tool calls removed), returns what has not been shown yet. */
  public finish(finalText: string): string {
    // Text with tool calls removed is trimmed, so allow for leading whitespace already shown.
    for (const shown of [this.emitted, this.emitted.trimStart()]) {
      if (finalText.startsWith(shown)) {
        return finalText.slice(shown.length);
      }
    }
    return '';
  }
}
