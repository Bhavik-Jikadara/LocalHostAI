import * as vscode from 'vscode';
import { getConfiguredEndpoints, getSettings, resolveModelParameters } from '../config/settings';
import { estimateTokens } from '../context/tokenBudget';
import { toImageDataUrl } from '../context/media';
import { OpenAiCompatibleClient } from '../provider/openAiCompatibleClient';
import { parseToolArguments, TextToolCallGuard } from '../provider/toolCalls';
import type { ChatMessage, DiscoveredModel, ToolDefinition } from '../provider/types';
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
      const caps = model.caps;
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
        // Tool calling lets Copilot Chat's agent mode use the model; "unknown" (custom servers)
        // is offered too, and a server that rejects tools reports a clear error.
        capabilities: { toolCalling: caps.tools !== 'none', imageInput: caps.vision },
        providerId: model.providerId,
        modelId: model.id,
      };
    });
  }

  public async provideLanguageModelChatResponse(
    model: LocalModelInfo,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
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

    const tools: ToolDefinition[] = (options.tools ?? []).map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: (tool.inputSchema as Record<string, unknown> | undefined) ?? { type: 'object', properties: {} },
      },
    }));
    const guard = tools.length > 0 ? new TextToolCallGuard() : undefined;
    const report = (text: string): void => {
      if (text) {
        progress.report(new vscode.LanguageModelTextPart(text));
      }
    };

    const controller = new AbortController();
    const sub = token.onCancellationRequested(() => controller.abort());
    try {
      const result = await new OpenAiCompatibleClient(endpoint, this.services.logger).streamChat(
        {
          model: model.modelId,
          messages: toChatMessages(messages),
          temperature: params.temperature,
          maxTokens: params.maxResponseTokens,
          tools: tools.length > 0 ? tools : undefined,
          toolChoice: tools.length > 0 && options.toolMode === vscode.LanguageModelChatToolMode.Required ? 'required' : undefined,
          signal: controller.signal,
          timeoutMs: settings.requestTimeoutMs,
        },
        { onToken: (text) => report(guard ? guard.push(text) : text) }
      );
      if (guard) {
        report(guard.finish(result.content));
      }
      for (const call of result.toolCalls) {
        let input: Record<string, unknown>;
        try {
          input = parseToolArguments(call.function.arguments);
        } catch {
          input = {};
        }
        progress.report(new vscode.LanguageModelToolCallPart(call.id, call.function.name, input));
      }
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

/**
 * Converts VS Code chat messages to OpenAI-style messages: assistant tool calls become
 * `tool_calls`, tool results become `tool` messages, and images become data URLs.
 */
export function toChatMessages(messages: readonly vscode.LanguageModelChatRequestMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const message of messages) {
    // 1 = User, 2 = Assistant; newer VS Code builds may also send 3 = System.
    const roleNumber = message.role as number;
    let text = '';
    const images: string[] = [];
    const toolCalls: NonNullable<ChatMessage['tool_calls']> = [];
    const toolResults: ChatMessage[] = [];
    for (const part of message.content) {
      if (part instanceof vscode.LanguageModelTextPart) {
        text += part.value;
      } else if (part instanceof vscode.LanguageModelToolCallPart) {
        toolCalls.push({
          id: part.callId,
          type: 'function',
          function: { name: part.name, arguments: JSON.stringify(part.input ?? {}) },
        });
      } else if (part instanceof vscode.LanguageModelToolResultPart) {
        toolResults.push({ role: 'tool', tool_call_id: part.callId, content: partsText(part.content) || '(no output)' });
      } else if (isDataPart(part) && part.mimeType.startsWith('image/')) {
        images.push(toImageDataUrl(part.mimeType, part.data));
      } else if (isDataPart(part)) {
        text += dataText(part);
      } else if (part && typeof part === 'object' && 'value' in part && typeof part.value === 'string') {
        text += part.value;
      }
    }
    if (roleNumber === 2) {
      if (text || toolCalls.length > 0) {
        out.push({ role: 'assistant', content: text, tool_calls: toolCalls.length > 0 ? toolCalls : undefined });
      }
      continue;
    }
    // Tool results must directly follow the assistant message that called the tools.
    out.push(...toolResults);
    if (text || images.length > 0) {
      out.push({ role: roleNumber === 3 ? 'system' : 'user', content: text, images: images.length > 0 ? images : undefined });
    }
  }
  return out;
}

function isDataPart(part: unknown): part is { mimeType: string; data: Uint8Array } {
  return (
    Boolean(part) &&
    typeof part === 'object' &&
    typeof (part as { mimeType?: unknown }).mimeType === 'string' &&
    (part as { data?: unknown }).data instanceof Uint8Array
  );
}

function dataText(part: { mimeType: string; data: Uint8Array }): string {
  return /^(text\/|application\/json)/.test(part.mimeType) ? new TextDecoder().decode(part.data) : '';
}

function partsText(parts: readonly unknown[]): string {
  return parts
    .map((part) => {
      if (part instanceof vscode.LanguageModelTextPart) {
        return part.value;
      }
      if (isDataPart(part)) {
        return dataText(part);
      }
      if (part && typeof part === 'object' && 'value' in part && typeof (part as { value: unknown }).value === 'string') {
        return (part as { value: string }).value;
      }
      return '';
    })
    .join('');
}

function messageText(message: vscode.LanguageModelChatRequestMessage): string {
  return toChatMessages([message])
    .map((m) => [m.content, ...(m.tool_calls ?? []).map((c) => `${c.function.name}(${c.function.arguments})`)].join(' '))
    .join('\n');
}
