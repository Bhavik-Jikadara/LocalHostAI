import * as vscode from 'vscode';
import { getSettings, resolveModelParameters } from '../config/settings';
import { collectEditorContext } from '../context/contextBuilder';
import { assemblePromptMessages } from '../context/tokenBudget';
import { LocalHostAiError } from '../provider/errors';
import { OpenAiCompatibleClient } from '../provider/openAiCompatibleClient';
import type { ChatMessage } from '../provider/types';
import type { ModelRegistry } from '../services/modelRegistry';
import type { ServerDiscoveryService } from '../services/serverDiscovery';
import type { Logger } from '../utils/logger';

export const CHAT_PARTICIPANT_ID = 'localhostai.chat';

/**
 * Registers the `@localhost` chat participant when the host editor supports `vscode.chat`.
 */
export function registerChatParticipant(
  extensionContext: vscode.ExtensionContext,
  discovery: ServerDiscoveryService,
  registry: ModelRegistry,
  logger: Logger
): vscode.Disposable | undefined {
  if (!vscode.chat || typeof vscode.chat.createChatParticipant !== 'function') {
    logger.warn('vscode.chat API is unavailable in this editor build; @localhost participant skipped.');
    return undefined;
  }

  const handler: vscode.ChatRequestHandler = async (
    request: vscode.ChatRequest,
    chatContext: vscode.ChatContext,
    stream: vscode.ChatResponseStream,
    token: vscode.CancellationToken
  ) => {
    let active = registry.getActiveModel();
    let endpoint = registry.resolveActiveEndpoint();

    if (!active || !endpoint) {
      stream.progress('Checking local LLM servers...');
      await discovery.refreshServers();
      active = registry.getActiveModel();
      endpoint = registry.resolveActiveEndpoint();
    }

    if (!active || !endpoint) {
      stream.markdown(
        'No local model is currently selected or detected.\n\n' +
          'Start **Ollama** (`http://localhost:11434`) or **LM Studio** (`http://localhost:1234`), ' +
          'then pick a model.'
      );
      stream.button({ command: 'localhostAI.selectModel', title: 'Select Local Model' });
      stream.button({ command: 'localhostAI.checkServers', title: 'Check Server Status' });
      return;
    }

    const editorContext = collectEditorContext({ includeOpenFiles: true, maxOpenFiles: 3 });
    for (const uri of editorContext.referencedUris) {
      stream.reference(uri);
    }

    const userPrompt = formatSlashCommandPrompt(request.command, request.prompt);
    const settings = getSettings();
    const modelParams = resolveModelParameters(active.providerId, active.modelId, settings);
    const history = extractChatHistory(chatContext.history);

    const messages = assemblePromptMessages({
      systemPrompt: modelParams.systemPrompt,
      userPrompt,
      history,
      contextSnippets: editorContext.snippets,
      contextLength: modelParams.contextLength,
      maxResponseTokens: modelParams.maxResponseTokens,
    });

    stream.progress(`Streaming from ${active.providerLabel} (${active.modelId})...`);

    const controller = new AbortController();
    const cancelSub = token.onCancellationRequested(() => controller.abort());
    const client = new OpenAiCompatibleClient(endpoint, logger);

    try {
      await client.streamChatCompletions(
        {
          model: active.modelId,
          messages,
          temperature: modelParams.temperature,
          maxTokens: modelParams.maxResponseTokens,
          signal: controller.signal,
          timeoutMs: settings.requestTimeoutMs,
        },
        {
          onToken: (chunk) => {
            stream.markdown(chunk);
          },
        }
      );
    } catch (err) {
      if (err instanceof LocalHostAiError && err.code === 'ABORTED') {
        stream.markdown('\n\n_Generation stopped._');
        return;
      }

      logger.error('Chat participant request failed', err);
      const message = err instanceof Error ? err.message : String(err);
      stream.markdown(`\n\n**LocalHost AI Error:** ${message}`);

      if (err instanceof LocalHostAiError) {
        if (err.code === 'SERVER_OFFLINE') {
          stream.button({ command: 'localhostAI.checkServers', title: 'Check Server Status' });
        } else if (err.code === 'MODEL_NOT_LOADED' || err.code === 'NO_MODELS_FOUND') {
          stream.button({ command: 'localhostAI.selectModel', title: 'Select Local Model' });
        }
      }
      stream.button({ command: 'localhostAI.showOutput', title: 'Show Output Log' });
    } finally {
      cancelSub.dispose();
    }
  };

  const participant = vscode.chat.createChatParticipant(CHAT_PARTICIPANT_ID, handler);
  participant.iconPath = vscode.Uri.joinPath(extensionContext.extensionUri, 'media', 'icon.png');
  return participant;
}

function formatSlashCommandPrompt(command: string | undefined, rawPrompt: string): string {
  const prompt = rawPrompt.trim();
  switch (command) {
    case 'explain':
      return prompt
        ? `Explain the selected/active code with focus on: ${prompt}`
        : 'Explain what the selected/active code does, its inputs/outputs, and any edge cases.';
    case 'refactor':
      return prompt
        ? `Refactor the selected/active code with this goal: ${prompt}`
        : 'Suggest a clean, idiomatic refactoring for the selected/active code and explain why.';
    case 'docstring':
      return prompt
        ? `Write documentation comments for the selected/active code. Extra instructions: ${prompt}`
        : 'Write idiomatic documentation comments / docstrings for the selected/active code.';
    default:
      return prompt || 'Help me with the active code.';
  }
}

function extractChatHistory(
  history: ReadonlyArray<vscode.ChatRequestTurn | vscode.ChatResponseTurn>
): ChatMessage[] {
  const messages: ChatMessage[] = [];

  for (const turn of history) {
    if (turn instanceof vscode.ChatRequestTurn) {
      const content = turn.prompt.trim();
      if (content) {
        messages.push({ role: 'user', content });
      }
    } else if (turn instanceof vscode.ChatResponseTurn) {
      const parts: string[] = [];
      for (const part of turn.response) {
        if (part instanceof vscode.ChatResponseMarkdownPart) {
          parts.push(part.value.value);
        }
      }
      const combined = parts.join('').trim();
      if (combined) {
        messages.push({ role: 'assistant', content: combined });
      }
    }
  }

  return messages;
}
