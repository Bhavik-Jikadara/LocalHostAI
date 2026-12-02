import * as vscode from 'vscode';
import { getConfiguredEndpoints, getSettings, resolveModelParameters } from '../config/settings';
import { estimateTokens } from '../context/tokenBudget';
import { OpenAiCompatibleClient } from '../provider/openAiCompatibleClient';
import type { ChatMessage, ChatRole, DiscoveredModel } from '../provider/types';
import type { ExtensionServices } from '../services/llmSession';

export const LM_VENDOR = 'localhostai';

interface LocalModelInfo extends vscode.LanguageModelChatInformation {
  readonly providerId: DiscoveredModel['providerId'];
  readonly modelId: string;
}

/**
 * Exposes discovered local models through VS Code's Language Model Chat Provider API,
 * so they appear in the native Chat model picker and are usable by other extensions via `vscode.lm`.
 * Requires VS Code 1.104+; on older builds `register()` is a no-op.
 */
export class LocalLanguageModelProvider implements vscode.LanguageModelChatProvider<LocalModelInfo> {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeLanguageModelChatInformation = this.onDidChangeEmitter.event;

  constructor(private readonly services: ExtensionServices) {}

  public static isSupported(): boolean {
    const lm = (vscode as { lm?: { registerLanguageModelChatProvider?: unknown } }).lm;
    return typeof lm?.registerLanguageModelChatProvider === 'function' &&
      typeof (vscode as { LanguageModelTextPart?: unknown }).LanguageModelTextPart === 'function';
  }

  /** Registers the provider and keeps it in sync with discovery and settings. */
  public static register(services: ExtensionServices): vscode.Disposable {
    if (!LocalLanguageModelProvider.isSupported()) {
      services.logger.debug('Language Model Chat Provider API unavailable; native model picker integration skipped.');
      return new vscode.Disposable(() => undefined);
    }

    const provider = new LocalLanguageModelProvider(services);
    let registration: vscode.Disposable | undefined;

    const sync = (): void => {
      const enabled = getSettings().languageModelProviderEnabled;
      if (enabled && !registration) {
        try {
          registration = vscode.lm.registerLanguageModelChatProvider(LM_VENDOR, provider);
          services.logger.info('Registered local models with the VS Code Chat model picker.');
        } catch (err) {
          services.logger.warn(`Could not register language model provider: ${String(err)}`);
        }
      } else if (!enabled && registration) {
        registration.dispose();
        registration = undefined;
      }
    };
    sync();

    const subscriptions = [
      services.discovery.onDidChange(() => provider.onDidChangeEmitter.fire()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('localhostAI.languageModelProvider.enabled')) {
          sync();
        } else if (e.affectsConfiguration('localhostAI')) {
          provider.onDidChangeEmitter.fire();
        }
      }),
    ];

    return new vscode.Disposable(() => {
      registration?.dispose();
      subscriptions.forEach((s) => s.dispose());
      provider.onDidChangeEmitter.dispose();
    });
  }

  public async provideLanguageModelChatInformation(): Promise<LocalModelInfo[]> {
    const { discovery, modelInfo } = this.services;
    if (discovery.getStatuses().length === 0) {
      await discovery.refreshServers();
    }
    const settings = getSettings();

    // Embedding models cannot chat, so they are not offered to Copilot Chat.
    return modelInfo.chatModels().map((model) => {
      const detected = modelInfo.getDetectedContextLength(model.providerId, model.id);
      const params = resolveModelParameters(model.providerId, model.id, settings, detected);
      return {
        id: `${model.providerId}:${model.id}`,
        name: model.id,
        family: model.id.split(/[:@/]/)[0] || model.id,
        version: model.id,
        detail: model.providerLabel,
        tooltip: `${model.providerLabel} — ${model.baseUrl} (runs locally)`,
        maxInputTokens: Math.max(256, params.contextLength - params.maxResponseTokens),
        maxOutputTokens: params.maxResponseTokens,
        capabilities: {},
        providerId: model.providerId,
        modelId: model.id,
      };
    });
  }

  public async provideLanguageModelChatResponse(
    model: LocalModelInfo,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    _options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken
  ): Promise<void> {
    const endpoint = getConfiguredEndpoints().find((ep) => ep.id === model.providerId);
    if (!endpoint) {
      throw new Error(`${model.detail ?? model.providerId} is no longer configured in LocalHost AI settings.`);
    }

    const settings = getSettings();
    const detected = this.services.modelInfo.getDetectedContextLength(model.providerId, model.modelId);
    const params = resolveModelParameters(model.providerId, model.modelId, settings, detected);

    const controller = new AbortController();
    const sub = token.onCancellationRequested(() => controller.abort());
    try {
      await new OpenAiCompatibleClient(endpoint, this.services.logger).streamChatCompletions(
        {
          model: model.modelId,
          messages: messages.map(toChatMessage).filter((m) => m.content.length > 0),
          temperature: params.temperature,
          maxTokens: params.maxResponseTokens,
          signal: controller.signal,
          timeoutMs: settings.requestTimeoutMs,
        },
        { onToken: (text) => progress.report(new vscode.LanguageModelTextPart(text)) }
      );
    } finally {
      sub.dispose();
    }
  }

  public async provideTokenCount(
    _model: LocalModelInfo,
    text: string | vscode.LanguageModelChatRequestMessage
  ): Promise<number> {
    return estimateTokens(typeof text === 'string' ? text : messageText(text));
  }
}

function toChatMessage(message: vscode.LanguageModelChatRequestMessage): ChatMessage {
  // 1 = User, 2 = Assistant; newer VS Code builds may also send 3 = System.
  const roleNumber = message.role as number;
  const role: ChatRole = roleNumber === 2 ? 'assistant' : roleNumber === 3 ? 'system' : 'user';
  return { role, content: messageText(message) };
}

function messageText(message: vscode.LanguageModelChatRequestMessage): string {
  return message.content
    .map((part) => {
      if (part && typeof part === 'object' && 'value' in part && typeof part.value === 'string') {
        return part.value;
      }
      return '';
    })
    .join('');
}
