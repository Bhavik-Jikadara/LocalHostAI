import * as path from 'path';
import * as vscode from 'vscode';
import { getSettings, type CustomPrompt } from '../config/settings';
import { isSensitiveFileName } from '../context/contextBuilder';
import { applyEditWithPreview } from '../edits/editPreview';
import { StreamingDocument } from '../edits/streamingDocument';
import { LocalHostAiError } from '../provider/errors';
import {
  generate,
  resolveActiveModel,
  withCancellableProgress,
  type ExtensionServices,
} from '../services/llmSession';
import { handleExtensionError } from '../ui/errorHandler';
import { preserveTrailingNewline } from './codeActions';
import {
  extractCodeFromResponse,
  renderPromptTemplate,
  renderPromptTemplateWithin,
  templateUsesVariable,
} from '../utils/text';
import { estimateTokens, trimTextToTokens } from '../context/tokenBudget';

/**
 * Renders a custom prompt against the active editor. Returns undefined if the user cancels
 * the `${input}` box. `input` can be supplied up front (e.g. from a chat message).
 */
export async function renderCustomPrompt(
  prompt: CustomPrompt,
  editor: vscode.TextEditor | undefined,
  input?: string,
  /** When set, the selection and file are shortened to fit; the instruction never is. */
  maxTokens?: number
): Promise<string | undefined> {
  let userInput = input ?? '';
  if (input === undefined && templateUsesVariable(prompt.prompt, 'input')) {
    const answer = await vscode.window.showInputBox({
      title: vscode.l10n.t('LocalHost AI: {0}', prompt.name),
      prompt: prompt.description ?? 'Input for this prompt',
      ignoreFocusOut: true,
    });
    if (answer === undefined) {
      return undefined;
    }
    userInput = answer;
  }

  const doc = editor?.document;
  const safeDoc = doc && !isSensitiveFileName(doc.fileName) ? doc : undefined;
  const variables = {
    selection: editor && safeDoc && !editor.selection.isEmpty ? safeDoc.getText(editor.selection) : '',
    file: safeDoc?.getText() ?? '',
    fileName: safeDoc ? path.basename(safeDoc.fileName) : '',
    language: doc?.languageId ?? 'plaintext',
    input: userInput,
  };
  if (maxTokens === undefined) {
    return renderPromptTemplate(prompt.prompt, variables);
  }
  return renderPromptTemplateWithin(prompt.prompt, variables, maxTokens) ?? renderPromptTemplate(prompt.prompt, variables);
}

export function findCustomPrompt(name: string): CustomPrompt | undefined {
  const lower = name.toLowerCase();
  return getSettings().customPrompts.find((p) => p.name.toLowerCase() === lower);
}

/**
 * Command: pick a custom prompt from `localhostAI.customPrompts` and run it.
 */
export async function runCustomPromptCommand(services: ExtensionServices): Promise<void> {
  const prompts = getSettings().customPrompts;
  type Item = vscode.QuickPickItem & { prompt?: CustomPrompt };
  const items: Item[] = prompts.map((p) => ({
    label: p.name,
    description: modeLabel(p.mode),
    detail: p.description,
    prompt: p,
  }));
  items.push({ label: '$(gear) Edit custom prompts in settings...', alwaysShow: true });

  const picked = await vscode.window.showQuickPick(items, {
    title: vscode.l10n.t('LocalHost AI: Run Custom Prompt'),
    placeHolder: prompts.length > 0 ? 'Pick a prompt' : 'No custom prompts yet — add some in settings',
    matchOnDetail: true,
  });
  if (!picked) {
    return;
  }
  if (!picked.prompt) {
    await vscode.commands.executeCommand('workbench.action.openSettingsJson', {
      revealSetting: { key: 'localhostAI.customPrompts' },
    });
    return;
  }
  await runCustomPrompt(services, picked.prompt);
}

async function runCustomPrompt(services: ExtensionServices, prompt: CustomPrompt): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (prompt.mode === 'replace' && (!editor || editor.selection.isEmpty)) {
    vscode.window.showInformationMessage(vscode.l10n.t('"{0}" replaces the selection — select some code first.', prompt.name));
    return;
  }

  const resolved = await resolveActiveModel(services, { interactive: true });
  if (!resolved) {
    return;
  }
  const inputBudget = Math.max(256, resolved.params.contextLength - resolved.params.maxResponseTokens);
  const systemTokens = estimateTokens(resolved.params.systemPrompt) + 8;
  // Answers in Markdown may read a shortened file; replace/new-file modes must see all the code.
  const rendered = await renderCustomPrompt(
    prompt,
    editor,
    undefined,
    prompt.mode === 'markdown' ? inputBudget - systemTokens : undefined
  );
  if (rendered === undefined) {
    return;
  }
  if (prompt.mode !== 'markdown' && estimateTokens(rendered) > inputBudget - systemTokens) {
    // Trimming would cut the code (or the instruction) that the reply is meant to replace.
    await handleExtensionError(
      new LocalHostAiError(
        'CONTEXT_OVERFLOW',
        `"${prompt.name}" is too large for this model's context. Select less code or use a model with a larger context window.`
      ),
      services.logger
    );
    return;
  }
  const messages = [
    { role: 'system' as const, content: resolved.params.systemPrompt },
    { role: 'user' as const, content: trimTextToTokens(rendered, inputBudget - systemTokens) },
  ];
  const title = `LocalHost AI: ${prompt.name} (${resolved.model.modelId})...`;

  try {
    if (prompt.mode === 'markdown') {
      const output = await StreamingDocument.open({
        language: 'markdown',
        initialContent: `# ${prompt.name} — ${resolved.model.modelId}\n\n`,
      });
      await withCancellableProgress(
        title,
        async (signal) => {
          try {
            await generate(resolved, services.logger, { messages, signal, onToken: (t) => output.append(t) });
          } finally {
            await output.finish('\n');
          }
        },
        vscode.ProgressLocation.Window
      );
      return;
    }

    const documentVersion = editor?.document.version ?? 0;
    // Capture the target now: the selection may move while the model is generating.
    const targetRange = editor ? new vscode.Range(editor.selection.start, editor.selection.end) : undefined;
    const targetText = editor && targetRange ? editor.document.getText(targetRange) : '';
    const raw = await withCancellableProgress(title, (signal) =>
      generate(resolved, services.logger, { messages, signal, requireComplete: true })
    );
    const code = extractCodeFromResponse(raw);
    if (!code.trim()) {
      throw new LocalHostAiError('HTTP_ERROR', 'The local model returned an empty response.');
    }

    if (prompt.mode === 'replace' && editor) {
      await applyEditWithPreview({
        document: editor.document,
        range: targetRange ?? editor.selection,
        newText: preserveTrailingNewline(targetText, code),
        documentVersion,
        originalText: targetText,
        title: prompt.name,
        preview: resolved.settings.previewEdits,
      });
      return;
    }

    const doc = await vscode.workspace.openTextDocument({
      language: editor?.document.languageId ?? 'plaintext',
      content: code,
    });
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: false });
  } catch (err) {
    await handleExtensionError(err, services.logger);
  }
}

function modeLabel(mode: CustomPrompt['mode']): string {
  switch (mode) {
    case 'replace':
      return 'replaces selection';
    case 'newFile':
      return 'opens new file';
    default:
      return 'shows answer';
  }
}
