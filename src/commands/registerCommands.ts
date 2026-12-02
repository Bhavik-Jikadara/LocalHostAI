import * as vscode from 'vscode';
import type { ExtensionServices } from '../services/llmSession';
import type { ServerDiscoveryService } from '../services/serverDiscovery';
import type { Logger } from '../utils/logger';
import { runEditAction, runExplain, runGenerateTests } from './codeActions';
import { runGenerateCommitMessage } from './commitMessage';
import { runCustomPromptCommand } from './customPrompts';
import { showModelPicker } from './selectModel';

export function registerAllCommands(services: ExtensionServices): vscode.Disposable[] {
  const { discovery, registry, logger, apiKeys } = services;
  return [
    vscode.commands.registerCommand('localhostAI.selectModel', () =>
      showModelPicker(discovery, registry, services.modelInfo)
    ),
    vscode.commands.registerCommand('localhostAI.checkServers', () =>
      checkServersCommand(discovery, logger)
    ),
    vscode.commands.registerCommand('localhostAI.explainSelection', () => runExplain(services)),
    vscode.commands.registerCommand('localhostAI.refactorSelection', () =>
      runEditAction(services, 'refactor')
    ),
    vscode.commands.registerCommand('localhostAI.addDocstring', () =>
      runEditAction(services, 'docstring')
    ),
    vscode.commands.registerCommand('localhostAI.fixProblems', (uri?: unknown, range?: unknown) =>
      runEditAction(
        services,
        'fix',
        uri instanceof vscode.Uri && range instanceof vscode.Range ? { uri, range } : undefined
      )
    ),
    vscode.commands.registerCommand('localhostAI.generateTests', () => runGenerateTests(services)),
    vscode.commands.registerCommand('localhostAI.generateCommitMessage', (scm?: { rootUri?: vscode.Uri }) =>
      runGenerateCommitMessage(services, scm)
    ),
    vscode.commands.registerCommand('localhostAI.runCustomPrompt', () => runCustomPromptCommand(services)),
    vscode.commands.registerCommand('localhostAI.setCustomServerApiKey', () => apiKeys.promptAndStore()),
    vscode.commands.registerCommand('localhostAI.clearCustomServerApiKey', () => apiKeys.clear()),
    vscode.commands.registerCommand('localhostAI.toggleInlineCompletions', toggleInlineCompletions),
    vscode.commands.registerCommand('localhostAI.showOutput', () => logger.show()),
  ];
}

async function checkServersCommand(
  discovery: ServerDiscoveryService,
  logger: Logger
): Promise<void> {
  const statuses = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'LocalHost AI: Checking local LLM servers...',
      cancellable: false,
    },
    () => discovery.refreshServers()
  );

  const online = statuses.filter((s) => s.state === 'online');
  const totalModels = online.reduce((sum, s) => sum + s.models.length, 0);

  if (online.length === 0) {
    const summary = statuses
      .map((s) => `${s.endpoint.label} (${s.endpoint.baseUrl}): offline`)
      .join(' | ');
    logger.warn(`Server check found no running servers. ${summary}`);
    const action = await vscode.window.showWarningMessage(
      'No local LLM servers detected. Start Ollama (port 11434) or LM Studio (port 1234).',
      'Open Settings',
      'Show Log'
    );
    if (action === 'Open Settings') {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'localhostAI');
    } else if (action === 'Show Log') {
      logger.show();
    }
    return;
  }

  const parts = online.map(
    (s) => `${s.endpoint.label}: ${s.models.length} model(s) (${s.latencyMs ?? 0}ms)`
  );
  if (totalModels === 0) {
    const choice = await vscode.window.showWarningMessage(
      `Connected (${parts.join(', ')}), but no models were found. Pull or load a model first.`,
      'Show Log'
    );
    if (choice === 'Show Log') {
      logger.show();
    }
    return;
  }

  const action = await vscode.window.showInformationMessage(
    `LocalHost AI online — ${parts.join(', ')}.`,
    'Select Model'
  );
  if (action === 'Select Model') {
    await vscode.commands.executeCommand('localhostAI.selectModel');
  }
}

async function toggleInlineCompletions(): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('localhostAI');
  const current = cfg.get<boolean>('inlineCompletions.enabled', false);
  const next = !current;
  await cfg.update('inlineCompletions.enabled', next, vscode.ConfigurationTarget.Global);
  vscode.window.showInformationMessage(
    `LocalHost AI inline completions ${next ? 'enabled' : 'disabled'}.`
  );
}
