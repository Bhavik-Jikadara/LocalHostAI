import * as vscode from 'vscode';
import type { ProviderId, ServerEndpoint } from '../provider/types';

export interface ModelOverride {
  temperature?: number;
  contextLength?: number;
  maxResponseTokens?: number;
  systemPrompt?: string;
}

export interface EffectiveModelParams {
  temperature: number;
  contextLength: number;
  maxResponseTokens: number;
  systemPrompt: string;
}

export type CustomPromptMode = 'markdown' | 'replace' | 'newFile';

export interface CustomPrompt {
  name: string;
  description?: string;
  prompt: string;
  mode: CustomPromptMode;
}

export interface InlineCompletionSettings {
  enabled: boolean;
  debounceMs: number;
  maxTokens: number;
  /** "provider:model" or "model"; empty picks the best FIM-capable model. */
  model: string;
  crossFileContext: boolean;
}

export interface ExtensionSettings {
  ollamaUrl: string;
  lmStudioUrl: string;
  customServerName: string;
  customServerUrl: string;
  customServerApiKey: string;
  temperature: number;
  contextLength: number;
  maxResponseTokens: number;
  systemPrompt: string;
  modelOverrides: Record<string, ModelOverride>;
  discoveryTimeoutMs: number;
  requestTimeoutMs: number;
  inlineCompletions: InlineCompletionSettings;
  previewEdits: boolean;
  autoDetectContextLength: boolean;
  languageModelProviderEnabled: boolean;
  customPrompts: CustomPrompt[];
}

const DEFAULT_SYSTEM_PROMPT =
  'You are LocalHost AI, a concise, accurate coding assistant running locally on the developer\'s machine. Prefer clear, idiomatic code and brief explanations.';

export function getSettings(): ExtensionSettings {
  const cfg = vscode.workspace.getConfiguration('localhostAI');

  return {
    ollamaUrl: cfg.get<string>('ollamaUrl', 'http://localhost:11434/v1').trim(),
    lmStudioUrl: cfg.get<string>('lmStudioUrl', 'http://localhost:1234/v1').trim(),
    customServerName: cfg.get<string>('customServerName', 'Custom').trim() || 'Custom',
    customServerUrl: cfg.get<string>('customServerUrl', '').trim(),
    customServerApiKey: cfg.get<string>('customServerApiKey', '').trim(),
    temperature: clampNumber(cfg.get<number>('temperature', 0.2), 0, 2),
    contextLength: clampInt(cfg.get<number>('contextLength', 8192), 512, 131072),
    maxResponseTokens: clampInt(cfg.get<number>('maxResponseTokens', 1024), 64, 32768),
    systemPrompt: cfg.get<string>('systemPrompt', DEFAULT_SYSTEM_PROMPT),
    modelOverrides: cfg.get<Record<string, ModelOverride>>('modelOverrides', {}),
    discoveryTimeoutMs: clampInt(cfg.get<number>('discoveryTimeoutMs', 1500), 250, 10000),
    requestTimeoutMs: clampInt(cfg.get<number>('requestTimeoutMs', 60000), 5000, 600000),
    inlineCompletions: {
      enabled: cfg.get<boolean>('inlineCompletions.enabled', false),
      debounceMs: clampInt(cfg.get<number>('inlineCompletions.debounceMs', 400), 100, 3000),
      maxTokens: clampInt(cfg.get<number>('inlineCompletions.maxTokens', 128), 16, 512),
      model: cfg.get<string>('inlineCompletions.model', '').trim(),
      crossFileContext: cfg.get<boolean>('inlineCompletions.crossFileContext', true),
    },
    previewEdits: cfg.get<boolean>('previewEdits', true),
    autoDetectContextLength: cfg.get<boolean>('autoDetectContextLength', true),
    languageModelProviderEnabled: cfg.get<boolean>('languageModelProvider.enabled', true),
    customPrompts: sanitizeCustomPrompts(cfg.get<unknown>('customPrompts', [])),
  };
}

/**
 * Drops malformed custom prompt entries so a typo in settings.json never breaks the picker.
 */
export function sanitizeCustomPrompts(raw: unknown): CustomPrompt[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const prompts: CustomPrompt[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const e = entry as Record<string, unknown>;
    const name = typeof e.name === 'string' ? e.name.trim() : '';
    const prompt = typeof e.prompt === 'string' ? e.prompt : '';
    if (!name || !prompt.trim()) {
      continue;
    }
    const mode: CustomPromptMode =
      e.mode === 'replace' || e.mode === 'newFile' ? e.mode : 'markdown';
    prompts.push({
      name,
      prompt,
      mode,
      description: typeof e.description === 'string' ? e.description : undefined,
    });
  }
  return prompts;
}

/**
 * API key for the custom server held in VS Code SecretStorage. Cached here because
 * endpoint resolution is synchronous; kept up to date by ApiKeyStore.
 */
let secretCustomServerApiKey: string | undefined;

export function setSecretCustomServerApiKey(key: string | undefined): void {
  secretCustomServerApiKey = key?.trim() || undefined;
}

/**
 * Builds the list of configured ServerEndpoint objects from user settings.
 * Empty URLs are omitted so users can disable any individual server.
 */
export function getConfiguredEndpoints(settings: ExtensionSettings = getSettings()): ServerEndpoint[] {
  const endpoints: ServerEndpoint[] = [];

  if (settings.ollamaUrl) {
    endpoints.push({
      id: 'ollama',
      label: 'Ollama',
      baseUrl: settings.ollamaUrl,
    });
  }

  if (settings.lmStudioUrl) {
    endpoints.push({
      id: 'lmstudio',
      label: 'LM Studio',
      baseUrl: settings.lmStudioUrl,
    });
  }

  if (settings.customServerUrl) {
    endpoints.push({
      id: 'custom',
      label: settings.customServerName,
      baseUrl: settings.customServerUrl,
      apiKey: secretCustomServerApiKey ?? (settings.customServerApiKey || undefined),
    });
  }

  return endpoints;
}

/**
 * Merges global settings with per-model overrides (matching either "provider:model" or "model").
 *
 * When `detectedContextLength` is known (read from the server) and the user has not set a
 * per-model contextLength override, the global contextLength is capped to it, so prompts never
 * overflow a model with a smaller window. Detection never raises the configured budget.
 */
export function resolveModelParameters(
  providerId: ProviderId,
  modelId: string,
  settings: ExtensionSettings = getSettings(),
  detectedContextLength?: number
): EffectiveModelParams {
  const qualifiedKey = `${providerId}:${modelId}`;
  const override = settings.modelOverrides[qualifiedKey] ?? settings.modelOverrides[modelId] ?? {};

  return {
    temperature:
      typeof override.temperature === 'number'
        ? clampNumber(override.temperature, 0, 2)
        : settings.temperature,
    contextLength:
      typeof override.contextLength === 'number'
        ? clampInt(override.contextLength, 512, 131072)
        : capToDetected(settings.contextLength, detectedContextLength),
    maxResponseTokens:
      typeof override.maxResponseTokens === 'number'
        ? clampInt(override.maxResponseTokens, 64, 32768)
        : settings.maxResponseTokens,
    systemPrompt:
      typeof override.systemPrompt === 'string' && override.systemPrompt.trim().length > 0
        ? override.systemPrompt
        : settings.systemPrompt,
  };
}

function capToDetected(configured: number, detected: number | undefined): number {
  if (typeof detected !== 'number' || !Number.isFinite(detected) || detected <= 0) {
    return configured;
  }
  return clampInt(Math.min(configured, detected), 512, 131072);
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

function clampInt(value: number, min: number, max: number): number {
  return Math.round(clampNumber(value, min, max));
}
