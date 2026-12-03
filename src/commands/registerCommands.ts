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
    vscode.commands.registerCommand('localhostAI.createProjectRules', createProjectRules),
  ];
}

async function checkServersCommand(
  discovery: ServerDiscoveryService,
  logger: Logger
): Promise<void> {
  const statuses = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: vscode.l10n.t('LocalHost AI: Checking local LLM servers...'),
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
      vscode.l10n.t('No local LLM servers detected. Start Ollama (port 11434) or LM Studio (port 1234).'),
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
      vscode.l10n.t('Connected ({0}), but no models were found. Pull or load a model first.', parts.join(', ')),
      'Show Log'
    );
    if (choice === 'Show Log') {
      logger.show();
    }
    return;
  }

  const action = await vscode.window.showInformationMessage(
    vscode.l10n.t('LocalHost AI online — {0}.', parts.join(', ')),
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
    vscode.l10n.t('LocalHost AI inline completions {0}.', next ? 'enabled' : 'disabled')
  );
}

const AGENTS_TEMPLATE = [
  '# Project rules for AI assistants',
  '',
  'LocalHost AI adds this file to every chat, agent and edit request in this workspace.',
  'Keep it short: small local models follow a few clear rules better than long prose.',
  '',
  '## Code style',
  '- ',
  '',
  '## Build and test',
  '- Build: ',
  '- Test: ',
  '',
  '## Do not',
  '- ',
  '',
].join('\n');

/** Opens the workspace AGENTS.md, creating it from a template when missing. */
async function createProjectRules(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    void vscode.window.showInformationMessage(vscode.l10n.t('Open a folder first; project rules live in its AGENTS.md.'));
    return;
  }
  const uri = vscode.Uri.joinPath(folder.uri, 'AGENTS.md');
  try {
    await vscode.workspace.fs.stat(uri);
  } catch {
    await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(AGENTS_TEMPLATE));
  }
  await vscode.window.showTextDocument(uri);
}
