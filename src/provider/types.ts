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

export type ChatRole = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  temperature: number;
  maxTokens: number;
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
