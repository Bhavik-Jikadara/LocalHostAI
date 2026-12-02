import * as vscode from 'vscode';
import { registerChatParticipant } from './chat/chatParticipant';
import { registerAllCommands } from './commands/registerCommands';
import { LocalHostInlineCompletionProvider } from './completions/inlineCompletionProvider';
import { ModelRegistry } from './services/modelRegistry';
import { ServerDiscoveryService } from './services/serverDiscovery';
import { StatusBarController } from './ui/statusBar';
import { ChannelLogger } from './utils/logger';

export function activate(context: vscode.ExtensionContext): void {
  const outputChannel = vscode.window.createOutputChannel('LocalHost AI');
  const logger = new ChannelLogger(outputChannel);
  logger.info('Activating LocalHost AI...');

  const discovery = new ServerDiscoveryService(logger);
  const registry = new ModelRegistry(context, discovery);
  const statusBar = new StatusBarController(discovery, registry);
  const inlineProvider = new LocalHostInlineCompletionProvider(registry, logger);

  context.subscriptions.push(
    outputChannel,
    discovery,
    registry,
    statusBar,
    inlineProvider,
    ...registerAllCommands(discovery, registry, logger),
    vscode.languages.registerInlineCompletionItemProvider(
      [{ scheme: 'file' }, { scheme: 'untitled' }],
      inlineProvider
    )
  );

  const chatDisposable = registerChatParticipant(context, discovery, registry, logger);
  if (chatDisposable) {
    context.subscriptions.push(chatDisposable);
  }

  // Re-probe servers when endpoint URLs change in settings.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (
        event.affectsConfiguration('localhostAI.ollamaUrl') ||
        event.affectsConfiguration('localhostAI.lmStudioUrl') ||
        event.affectsConfiguration('localhostAI.customServerUrl') ||
        event.affectsConfiguration('localhostAI.customServerName') ||
        event.affectsConfiguration('localhostAI.customServerApiKey')
      ) {
        logger.info('Server configuration changed; refreshing local endpoints...');
        void discovery.refreshServers();
      }
    })
  );

  // Non-blocking startup discovery so editor startup is never delayed.
  void discovery.refreshServers();
}

export function deactivate(): void {
  // All resources are registered in context.subscriptions and disposed by VS Code.
}
