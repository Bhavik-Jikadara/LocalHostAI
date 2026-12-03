export type ProviderId = 'ollama' | 'lmstudio' | 'custom';

export interface ServerEndpoint {
  id: ProviderId;
  label: string;
  baseUrl: string;
  apiKey?: string;
}

export interface DiscoveredModel {
  id: string;
  providerId: ProviderId;
  providerLabel: string;
  baseUrl: string;
}

export type ServerState = 'online' | 'offline' | 'unconfigured';

export interface ServerStatus {
  endpoint: ServerEndpoint;
  state: ServerState;
  models: DiscoveredModel[];
  latencyMs?: number;
  errorMessage?: string;
  checkedAt: number;
}

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

/** An OpenAI-style function call requested by the model. `arguments` is a JSON string. */
export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: ChatRole;
  content: string;
  /** Present on assistant messages that request tool calls. */
  tool_calls?: ToolCall[];
  /** Present on `tool` messages: the call this result answers. */
  tool_call_id?: string;
}

/** OpenAI-style function tool definition (JSON Schema parameters). */
export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatStreamResult {
  content: string;
  toolCalls: ToolCall[];
  /** finish_reason reported by the server (stop, length, tool_calls, ...). */
  finishReason?: string;
  /** True when the server stopped because it hit max_tokens. */
  truncated?: boolean;
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  temperature: number;
  maxTokens: number;
  tools?: ToolDefinition[];
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface CompletionRequest {
  model: string;
  prompt: string;
  suffix?: string;
  temperature: number;
  maxTokens: number;
  stop?: string[];
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface StreamCallbacks {
  onToken: (token: string) => void;
}
