import * as vscode from 'vscode';
import {
  getSettings,
  resolveModelParameters,
  type EffectiveModelParams,
  type ExtensionSettings,
} from '../config/settings';
import { withProjectRules } from '../context/projectRules';
import { LocalHostAiError } from '../provider/errors';
import { OpenAiCompatibleClient } from '../provider/openAiCompatibleClient';
import type { ChatMessage, ServerEndpoint } from '../provider/types';
import type { Logger } from '../utils/logger';
import type { ApiKeyStore } from './apiKeyStore';
import { folderFor, loadProjectRules } from './projectRules';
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
        vscode.l10n.t('No local LLM is active. Start Ollama or LM Studio and select a model.'),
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
  // Team conventions from AGENTS.md / .localhostai/rules apply to every request.
  params.systemPrompt = withProjectRules(params.systemPrompt, await loadProjectRules(folderFor(vscode.window.activeTextEditor)));
  return { model, endpoint, params, settings };
}

export interface GenerateOptions {
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  onToken?: (token: string) => void;
  signal?: AbortSignal;
  /**
   * Throw TRUNCATED when the server stops at max_tokens. Use for output that replaces code or
   * is applied as-is, where a cut-off answer must never be used.
   */
  requireComplete?: boolean;
}

/** Output budget for a reply that must reproduce `inputTokens` of code (plus some slack). */
export function editOutputTokens(resolved: ResolvedModel, inputTokens: number): number {
  const wanted = Math.ceil(inputTokens * 1.5) + 256;
  return Math.max(resolved.params.maxResponseTokens, Math.min(wanted, Math.floor(resolved.params.contextLength / 2)));
}

/** Streams a chat completion from the resolved model and returns the full text. */
export async function generate(
  resolved: ResolvedModel,
  logger: Logger,
  options: GenerateOptions
): Promise<string> {
  const client = new OpenAiCompatibleClient(resolved.endpoint, logger);
  const result = await client.streamChat(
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
  if (options.requireComplete && result.truncated) {
    throw new LocalHostAiError(
      'TRUNCATED',
      `The reply from ${resolved.model.modelId} was cut off at the response limit, so it was not applied. ` +
        'Select less code or raise localhostAI.maxResponseTokens.'
    );
  }
  return result.content;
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
