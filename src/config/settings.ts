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

export interface InlineCompletionSettings {
  enabled: boolean;
  debounceMs: number;
  maxTokens: number;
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
    },
  };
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
      apiKey: settings.customServerApiKey || undefined,
    });
  }

  return endpoints;
}

/**
 * Merges global settings with per-model overrides (matching either "provider:model" or "model").
 */
export function resolveModelParameters(
  providerId: ProviderId,
  modelId: string,
  settings: ExtensionSettings = getSettings()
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
        : settings.contextLength,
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

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

function clampInt(value: number, min: number, max: number): number {
  return Math.round(clampNumber(value, min, max));
}
