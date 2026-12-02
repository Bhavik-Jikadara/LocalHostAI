import * as vscode from 'vscode';
import { getSettings, resolveModelParameters } from '../config/settings';
import { collectEditorContext } from '../context/contextBuilder';
import { assemblePromptMessages } from '../context/tokenBudget';
import { LocalHostAiError } from '../provider/errors';
import { OpenAiCompatibleClient } from '../provider/openAiCompatibleClient';
import type { ModelRegistry } from '../services/modelRegistry';
import type { ServerDiscoveryService } from '../services/serverDiscovery';
import { handleExtensionError } from '../ui/errorHandler';
import type { Logger } from '../utils/logger';

export type CodeActionKind = 'explain' | 'refactor' | 'docstring';

/**
 * Executes Explain, Refactor, or Add Docstring on the active editor's selection.
 */
export async function runSelectionCodeAction(
  kind: CodeActionKind,
  discovery: ServerDiscoveryService,
  registry: ModelRegistry,
  logger: Logger
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showInformationMessage('Open a file in the editor first.');
    return;
  }

  if (editor.selection.isEmpty) {
    vscode.window.showInformationMessage('Select some code first to run this LocalHost AI action.');
    return;
  }

  let active = registry.getActiveModel();
  let endpoint = registry.resolveActiveEndpoint();

  if (!active || !endpoint) {
    await discovery.refreshServers();
    active = registry.getActiveModel();
    endpoint = registry.resolveActiveEndpoint();
  }

  if (!active || !endpoint) {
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
    return;
  }

  const resolvedModel = active;
  const resolvedEndpoint = endpoint;

  const selection = editor.selection;
  const selectedCode = editor.document.getText(selection);
  const languageId = editor.document.languageId;
  const documentVersion = editor.document.version;

  const settings = getSettings();
  const modelParams = resolveModelParameters(resolvedModel.providerId, resolvedModel.modelId, settings);
  const editorContext = collectEditorContext({ includeOpenFiles: false });

  const userPrompt = buildActionPrompt(kind, languageId, selectedCode);
  const messages = assemblePromptMessages({
    systemPrompt: modelParams.systemPrompt,
    userPrompt,
    history: [],
    contextSnippets: editorContext.snippets,
    contextLength: modelParams.contextLength,
    maxResponseTokens: modelParams.maxResponseTokens,
  });

  const titleMap: Record<CodeActionKind, string> = {
    explain: 'Explaining selection',
    refactor: 'Refactoring selection',
    docstring: 'Generating docstring',
  };

  try {
    const outputText = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `LocalHost AI: ${titleMap[kind]} (${resolvedModel.modelId})...`,
        cancellable: true,
      },
      async (_progress, token) => {
        const controller = new AbortController();
        const sub = token.onCancellationRequested(() => controller.abort());
        const client = new OpenAiCompatibleClient(resolvedEndpoint, logger);

        try {
          return await client.streamChatCompletions(
            {
              model: resolvedModel.modelId,
              messages,
              temperature: kind === 'explain' ? modelParams.temperature : Math.min(modelParams.temperature, 0.2),
              maxTokens: modelParams.maxResponseTokens,
              signal: controller.signal,
              timeoutMs: settings.requestTimeoutMs,
            },
            {
              onToken: () => undefined,
            }
          );
        } finally {
          sub.dispose();
        }
      }
    );

    if (!outputText.trim()) {
      throw new LocalHostAiError('HTTP_ERROR', 'The local model returned an empty response.');
    }

    if (kind === 'explain') {
      const header = `# LocalHost AI — Explanation (${resolvedModel.modelId})\n\n`;
      const doc = await vscode.workspace.openTextDocument({
        content: header + outputText.trim() + '\n',
        language: 'markdown',
      });
      await vscode.window.showTextDocument(doc, {
        viewColumn: vscode.ViewColumn.Beside,
        preview: true,
        preserveFocus: true,
      });
      return;
    }

    const replacement = stripMarkdownCodeFences(outputText);
    if (!replacement) {
      throw new LocalHostAiError('HTTP_ERROR', 'Could not extract code from model response.');
    }

    if (editor.document.version !== documentVersion) {
      const applyAnyway = await vscode.window.showWarningMessage(
        'The file changed while LocalHost AI was generating. Apply replacement anyway?',
        'Apply',
        'Cancel'
      );
      if (applyAnyway !== 'Apply') {
        return;
      }
    }

    const applied = await editor.edit((editBuilder) => {
      editBuilder.replace(selection, replacement);
    });

    if (!applied) {
      vscode.window.showWarningMessage('Could not apply the generated edit to the document.');
    }
  } catch (err) {
    await handleExtensionError(err, logger);
  }
}

function buildActionPrompt(kind: CodeActionKind, languageId: string, selectedCode: string): string {
  switch (kind) {
    case 'explain':
      return (
        `Explain the following ${languageId} code clearly and concisely. ` +
        `Cover purpose, key logic, and notable edge cases.\n\n` +
        `\`\`\`${languageId}\n${selectedCode}\n\`\`\``
      );
    case 'refactor':
      return (
        `Refactor the following ${languageId} code for clarity, maintainability, and correctness while preserving behavior. ` +
        `Return ONLY the refactored ${languageId} code with no surrounding explanation.\n\n` +
        `\`\`\`${languageId}\n${selectedCode}\n\`\`\``
      );
    case 'docstring':
      return (
        `Add an idiomatic docstring / documentation comment to the following ${languageId} code. ` +
        `Return ONLY the resulting ${languageId} code (documentation comment plus original code unchanged), with no surrounding explanation.\n\n` +
        `\`\`\`${languageId}\n${selectedCode}\n\`\`\``
      );
  }
}

/**
 * Strips leading/trailing Markdown code fences often emitted by 7B-class models
 * even when asked for raw code.
 */
export function stripMarkdownCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/^```[\w-]*\r?\n([\s\S]*?)\r?\n?```$/);
  if (fenceMatch) {
    return fenceMatch[1];
  }
  return trimmed;
}
