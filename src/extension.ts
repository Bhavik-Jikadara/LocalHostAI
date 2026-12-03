import * as vscode from 'vscode';
import { registerChatParticipant } from './chat/chatParticipant';
import { registerChatActionCommand } from './chat/pendingActions';
import { ChatEngine } from './chatView/chatEngine';
import { ChatViewManager } from './chatView/chatViews';
import { runInlineChat } from './commands/inlineChat';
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
  const modelInfo = new ModelInfoService(discovery, registry, logger);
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

  // Chat panel (sidebar + editor tabs) and inline chat.
  const chatEngine = new ChatEngine(services);
  const chatViews = new ChatViewManager(chatEngine, context.extensionUri);
  context.subscriptions.push(
    chatEngine,
    chatViews,
    ...chatViews.register(),
    vscode.commands.registerCommand('localhostAI.openChat', () => chatViews.showSidebar()),
    vscode.commands.registerCommand('localhostAI.newChat', async () => (await chatViews.showSidebar()).newChat()),
    vscode.commands.registerCommand('localhostAI.openChatInEditor', (conversationId?: unknown) =>
      chatViews.openPanel(typeof conversationId === 'string' ? conversationId : undefined)
    ),
    vscode.commands.registerCommand('localhostAI.addSelectionToChat', async () =>
      (await chatViews.showSidebar()).attachSelection()
    ),
    vscode.commands.registerCommand('localhostAI.inlineChat', () => runInlineChat(services)),
    vscode.commands.registerCommand('localhostAI.indexCodebase', () => indexCodebase(chatEngine, logger)),
    vscode.commands.registerCommand('localhostAI.clearCodebaseIndex', async () => {
      for (const folder of vscode.workspace.workspaceFolders ?? []) {
        await chatEngine.codebase.get(folder).clear();
      }
      vscode.window.setStatusBarMessage('LocalHost AI: codebase index cleared', 3000);
    })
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

/** Builds or refreshes the @codebase index for every workspace folder, with progress. */
async function indexCodebase(chatEngine: ChatEngine, logger: ChannelLogger): Promise<void> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) {
    void vscode.window.showInformationMessage('Open a folder to index it for @codebase.');
    return;
  }
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'LocalHost AI: Indexing codebase', cancellable: true },
      async (progress, token) => {
        const controller = new AbortController();
        const sub = token.onCancellationRequested(() => controller.abort());
        try {
          for (const folder of folders) {
            const index = chatEngine.codebase.get(folder);
            progress.report({ message: `${folder.name} with ${index.resolveTarget().label}` });
            await index.build(progress, controller.signal);
          }
        } finally {
          sub.dispose();
        }
      }
    );
    const totals = folders.map((f) => chatEngine.codebase.get(f));
    const files = totals.reduce((n, i) => n + i.fileCount, 0);
    const chunks = totals.reduce((n, i) => n + i.chunkCount, 0);
    void vscode.window.showInformationMessage(
      `LocalHost AI: indexed ${files} files (${chunks} chunks). Type @codebase in chat to search it.`
    );
  } catch (err) {
    if (err instanceof Error && /cancel/i.test(err.message)) {
      return;
    }
    logger.error('Codebase indexing failed', err);
    void vscode.window.showErrorMessage(`LocalHost AI: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function deactivate(): void {
  // All resources are registered in context.subscriptions and disposed by VS Code.
}
