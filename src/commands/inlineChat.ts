import * as vscode from 'vscode';
import { applyEditWithPreview } from '../edits/editPreview';
import { shiftRange, type OffsetRange } from '../edits/rangeTracker';
import { relocateSnippet } from '../edits/relocate';
import { buildInlineEditPrompt } from '../prompts/prompts';
import { LocalHostAiError } from '../provider/errors';
import { estimateTokens } from '../context/tokenBudget';
import {
  generate,
  resolveActiveModel,
  withCancellableProgress,
  type ExtensionServices,
} from '../services/llmSession';
import { handleExtensionError } from '../ui/errorHandler';
import { extractCodeFromResponse } from '../utils/text';

const CONTEXT_LINES = 60;
let lastInstruction = '';

/**
 * Inline chat (Ctrl+Alt+E): ask for a change at the cursor or selection, review it as a diff,
 * then apply, discard, or refine the instruction.
 */
export async function runInlineChat(services: ExtensionServices): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showInformationMessage(vscode.l10n.t('Open a file in the editor first.'));
    return;
  }
  const document = editor.document;
  const hasSelection = !editor.selection.isEmpty;
  const originalText = document.getText(editor.selection);
  // Follow the target through edits made between refinements (or while the model works).
  let target: OffsetRange | undefined = {
    start: document.offsetAt(editor.selection.start),
    end: document.offsetAt(editor.selection.end),
  };
  let lastStart = target.start;
  const tracking = vscode.workspace.onDidChangeTextDocument((e) => {
    if (e.document === document && target) {
      target = shiftRange(target, e.contentChanges);
    }
  });
  try {
    await inlineChatLoop();
  } finally {
    tracking.dispose();
  }

  async function inlineChatLoop(): Promise<void> {
    let instruction = await askInstruction(hasSelection, lastInstruction);
    while (instruction) {
      lastInstruction = instruction;
      const resolved = await resolveActiveModel(services, { interactive: true });
      if (!resolved) {
        return;
      }
      if (!target && hasSelection) {
        // An edit touched the selected code: find it again by its text.
        const offset = relocateSnippet(document.getText(), originalText, lastStart);
        target = offset === undefined ? undefined : { start: offset, end: offset + originalText.length };
      }
      if (!target) {
        void vscode.window.showWarningMessage(
          vscode.l10n.t('LocalHost AI: The code for this inline chat was changed. Select it again and retry.')
        );
        return;
      }
      lastStart = target.start;
      const range = new vscode.Range(document.positionAt(target.start), document.positionAt(target.end));
      const currentText = document.getText(range);

      const startLine = Math.max(0, range.start.line - CONTEXT_LINES);
      const endLine = Math.min(document.lineCount - 1, range.end.line + CONTEXT_LINES);
      const before = document.getText(new vscode.Range(startLine, 0, range.start.line, range.start.character));
      const after = document.getText(
        new vscode.Range(range.end.line, range.end.character, endLine, document.lineAt(endLine).text.length)
      );
      const prompt = buildInlineEditPrompt({
        instruction,
        languageId: document.languageId,
        selection: hasSelection ? document.getText(range) : undefined,
        before,
        after,
      });

      const documentVersion = document.version;
      let replacement: string;
      try {
        const raw = await withCancellableProgress(
          `LocalHost AI: ${truncate(instruction, 50)} (${resolved.model.modelId})...`,
          (signal) =>
            generate(resolved, services.logger, {
              messages: [
                { role: 'system', content: resolved.params.systemPrompt },
                { role: 'user', content: prompt },
              ],
              maxTokens: Math.max(resolved.params.maxResponseTokens, Math.min(4096, estimateTokens(prompt))),
              temperature: Math.min(resolved.params.temperature, 0.2),
              signal,
              requireComplete: true,
            })
        );
        replacement = extractCodeFromResponse(raw);
        if (!replacement.trim()) {
          throw new LocalHostAiError('HTTP_ERROR', 'The local model returned an empty response.');
        }
      } catch (err) {
        await handleExtensionError(err, services.logger);
        return;
      }

      const applied = await applyEditWithPreview({
        document,
        range,
        newText: hasSelection && !replacement.endsWith('\n') && document.getText(range).endsWith('\n')
          ? `${replacement}\n`
          : replacement,
        documentVersion,
        originalText: currentText,
        title: truncate(instruction, 60),
        preview: true,
      });
      if (applied) {
        return;
      }

      const next = await vscode.window.showInformationMessage(
        vscode.l10n.t('LocalHost AI: Change discarded.'),
        'Refine Instruction'
      );
      instruction = next ? await askInstruction(hasSelection, instruction) : undefined;
    }
  }
}

function askInstruction(hasSelection: boolean, value: string): Thenable<string | undefined> {
  return vscode.window
    .showInputBox({
      title: 'LocalHost AI — Inline Chat',
      prompt: hasSelection ? 'Describe how to change the selected code' : 'Describe the code to insert at the cursor',
      placeHolder: hasSelection ? 'e.g. add error handling, convert to async/await' : 'e.g. a function that parses ISO dates',
      value,
      valueSelection: [0, value.length],
      ignoreFocusOut: true,
    })
    .then((text) => (text && text.trim() ? text.trim() : undefined));
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
