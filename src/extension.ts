import * as vscode from 'vscode';
import { registerChatParticipant } from './chat/chatParticipant';
import { registerChatActionCommand } from './chat/pendingActions';
import { registerAllCommands } from './commands/registerCommands';
import { LocalHostInlineCompletionProvider } from './completions/inlineCompletionProvider';
import { registerEditPreview } from './edits/editPreview';
import { LocalHostCodeActionProvider } from './providers/codeActionProvider';
import { LocalLanguageModelProvider } from './providers/languageModelProvider';
import { ApiKeyStore } from './services/apiKeyStore';
import type { ExtensionServices } from './services/llmSession';
import { ModelInfoService } from './services/modelInfoService';
import { ModelRegistry } from './services/modelRegistry';
import { ServerDiscoveryService } from './services/serverDiscovery';
import { InlineCompletionStatus } from './ui/inlineStatus';
import { StatusBarController } from './ui/statusBar';
import { ChannelLogger } from './utils/logger';

export function activate(context: vscode.ExtensionContext): void {
  const outputChannel = vscode.window.createOutputChannel('LocalHost AI');
  const logger = new ChannelLogger(outputChannel);
  logger.info('Activating LocalHost AI...');

  const apiKeys = new ApiKeyStore(context.secrets, logger);
  const discovery = new ServerDiscoveryService(logger);
  const registry = new ModelRegistry(context, discovery);
  const modelInfo = new ModelInfoService(registry, logger);
  const statusBar = new StatusBarController(discovery, registry);
  const inlineStatus = new InlineCompletionStatus();
  const inlineProvider = new LocalHostInlineCompletionProvider(registry, logger);

  const services: ExtensionServices = { context, discovery, registry, modelInfo, apiKeys, logger };

  context.subscriptions.push(
    outputChannel,
    apiKeys,
    discovery,
    registry,
    modelInfo,
    statusBar,
    inlineStatus,
    inlineProvider,
    ...registerAllCommands(services),
    ...registerEditPreview(),
    registerChatActionCommand(),
    vscode.languages.registerInlineCompletionItemProvider(
      [{ scheme: 'file' }, { scheme: 'untitled' }],
      inlineProvider
    ),
    vscode.languages.registerCodeActionsProvider(
      [{ scheme: 'file' }, { scheme: 'untitled' }],
      new LocalHostCodeActionProvider(),
      { providedCodeActionKinds: LocalHostCodeActionProvider.providedCodeActionKinds }
    ),
    LocalLanguageModelProvider.register(services)
  );

  const chatDisposable = registerChatParticipant(services);
  if (chatDisposable) {
    context.subscriptions.push(chatDisposable);
  }

  const refreshEndpoints = (reason: string): void => {
    logger.info(`${reason}; refreshing local endpoints...`);
    modelInfo.clear();
    void discovery.refreshServers();
  };

  // Re-probe servers when endpoint URLs or credentials change.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (
        event.affectsConfiguration('localhostAI.ollamaUrl') ||
        event.affectsConfiguration('localhostAI.lmStudioUrl') ||
        event.affectsConfiguration('localhostAI.customServerUrl') ||
        event.affectsConfiguration('localhostAI.customServerName') ||
        event.affectsConfiguration('localhostAI.customServerApiKey')
      ) {
        refreshEndpoints('Server configuration changed');
      } else if (event.affectsConfiguration('localhostAI.autoDetectContextLength')) {
        modelInfo.clear();
      }
    }),
    apiKeys.onDidChange(() => refreshEndpoints('Custom server API key changed'))
  );

  // Load the stored API key before the first probe so authenticated custom servers are detected.
  // Discovery itself stays non-blocking so editor startup is never delayed.
  void apiKeys.load().finally(() => discovery.refreshServers());
}

export function deactivate(): void {
  // All resources are registered in context.subscriptions and disposed by VS Code.
}
