import * as vscode from 'vscode';
import {
  getSettings,
  resolveModelParameters,
  type EffectiveModelParams,
  type ExtensionSettings,
} from '../config/settings';
import { OpenAiCompatibleClient } from '../provider/openAiCompatibleClient';
import type { ChatMessage, ServerEndpoint } from '../provider/types';
import type { Logger } from '../utils/logger';
import type { ApiKeyStore } from './apiKeyStore';
import type { ModelInfoService } from './modelInfoService';
import type { ActiveModelSelection, ModelRegistry } from './modelRegistry';
import type { ServerDiscoveryService } from './serverDiscovery';

/** Long-lived services shared by commands, chat, and providers. */
export interface ExtensionServices {
  readonly context: vscode.ExtensionContext;
  readonly discovery: ServerDiscoveryService;
  readonly registry: ModelRegistry;
  readonly modelInfo: ModelInfoService;
  readonly apiKeys: ApiKeyStore;
  readonly logger: Logger;
}

export interface ResolvedModel {
  model: ActiveModelSelection;
  endpoint: ServerEndpoint;
  params: EffectiveModelParams;
  settings: ExtensionSettings;
}

/**
 * Returns the active model and its effective parameters, re-probing servers once if needed.
 * With `interactive`, shows an actionable warning when no model is available.
 */
export async function resolveActiveModel(
  services: ExtensionServices,
  options: { interactive: boolean }
): Promise<ResolvedModel | undefined> {
  const { discovery, registry, modelInfo } = services;
  let model = registry.getActiveModel();
  let endpoint = registry.resolveActiveEndpoint();

  if (!model || !endpoint) {
    await discovery.refreshServers();
    model = registry.getActiveModel();
    endpoint = registry.resolveActiveEndpoint();
  }

  if (!model || !endpoint) {
    if (options.interactive) {
      const choice = await vscode.window.showWarningMessage(
        'No local LLM is active. Start Ollama or LM Studio and select a model.',
        'Select Model',
        'Check Servers'
      );
      if (choice === 'Select Model') {
        await vscode.commands.executeCommand('localhostAI.selectModel');
      } else if (choice === 'Check Servers') {
        await vscode.commands.executeCommand('localhostAI.checkServers');
      }
    }
    return undefined;
  }

  const detected = await modelInfo.ensureDetected(model);
  const settings = getSettings();
  const params = resolveModelParameters(model.providerId, model.modelId, settings, detected);
  return { model, endpoint, params, settings };
}

export interface GenerateOptions {
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  onToken?: (token: string) => void;
  signal?: AbortSignal;
}

/** Streams a chat completion from the resolved model and returns the full text. */
export function generate(
  resolved: ResolvedModel,
  logger: Logger,
  options: GenerateOptions
): Promise<string> {
  const client = new OpenAiCompatibleClient(resolved.endpoint, logger);
  return client.streamChatCompletions(
    {
      model: resolved.model.modelId,
      messages: options.messages,
      temperature: options.temperature ?? resolved.params.temperature,
      maxTokens: options.maxTokens ?? resolved.params.maxResponseTokens,
      signal: options.signal,
      timeoutMs: resolved.settings.requestTimeoutMs,
    },
    { onToken: options.onToken ?? (() => undefined) }
  );
}

/**
 * Runs `task` under a cancellable progress notification and wires cancellation to an AbortSignal.
 */
export function withCancellableProgress<T>(
  title: string,
  task: (signal: AbortSignal, progress: vscode.Progress<{ message?: string }>) => Promise<T>,
  location: vscode.ProgressLocation = vscode.ProgressLocation.Notification
): Thenable<T> {
  return vscode.window.withProgress(
    { location, title, cancellable: true },
    async (progress, token) => {
      const controller = new AbortController();
      const sub = token.onCancellationRequested(() => controller.abort());
      try {
        return await task(controller.signal, progress);
      } finally {
        sub.dispose();
      }
    }
  );
}
