import * as vscode from 'vscode';
import {
  collectEditorContext,
  expandToFullLines,
  getDiagnosticSummaries,
} from '../context/contextBuilder';
import { assemblePromptMessages, estimateTokens } from '../context/tokenBudget';
import { applyEditWithPreview } from '../edits/editPreview';
import { StreamingDocument } from '../edits/streamingDocument';
import {
  buildEditPrompt,
  buildExplainPrompt,
  buildTestsPrompt,
  type EditActionKind,
} from '../prompts/prompts';
import { LocalHostAiError } from '../provider/errors';
import {
  editOutputTokens,
  generate,
  resolveActiveModel,
  withCancellableProgress,
  type ExtensionServices,
  type ResolvedModel,
} from '../services/llmSession';
import { handleExtensionError } from '../ui/errorHandler';
import { extractCodeFromResponse, suggestTestFilePath } from '../utils/text';
import { detectTestFramework } from './testFramework';

export type CodeActionKind = 'explain' | EditActionKind;

const EDIT_TITLES: Record<EditActionKind, string> = {
  refactor: 'Refactor',
  docstring: 'Add docstring',
  fix: 'Fix problems',
};

/** Largest enclosing function/method (in lines) that a Fix may rewrite as a whole. */
const MAX_FIX_SYMBOL_LINES = 120;

function requireEditor(): vscode.TextEditor | undefined {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showInformationMessage(vscode.l10n.t('Open a file in the editor first.'));
  }
  return editor;
}

function buildMessages(
  resolved: ResolvedModel,
  userPrompt: string,
  includeOpenFiles = false,
  edit?: { outputTokens: number }
) {
  // The prompt already holds the code; do not send the selection a second time.
  const editorContext = collectEditorContext({ includeOpenFiles, includeSelection: false });
  return assemblePromptMessages({
    systemPrompt: resolved.params.systemPrompt,
    userPrompt,
    history: [],
    contextSnippets: editorContext.snippets,
    contextLength: resolved.params.contextLength,
    maxResponseTokens: edit?.outputTokens ?? resolved.params.maxResponseTokens,
    preserveUserPrompt: Boolean(edit),
  });
}

/**
 * Explains the selection (or the whole file) by streaming Markdown into a document beside the editor.
 */
export async function runExplain(services: ExtensionServices): Promise<void> {
  const editor = requireEditor();
  if (!editor) {
    return;
  }
  const resolved = await resolveActiveModel(services, { interactive: true });
  if (!resolved) {
    return;
  }

  const doc = editor.document;
  const code = editor.selection.isEmpty ? doc.getText() : doc.getText(editor.selection);
  if (!code.trim()) {
    vscode.window.showInformationMessage(vscode.l10n.t('There is no code to explain.'));
    return;
  }
  const messages = buildMessages(resolved, buildExplainPrompt(doc.languageId, code));

  try {
    const output = await StreamingDocument.open({
      language: 'markdown',
      initialContent: `# LocalHost AI — Explanation (${resolved.model.modelId})\n\n`,
    });
    await withCancellableProgress(
      `LocalHost AI: Explaining (${resolved.model.modelId})...`,
      async (signal) => {
        try {
          await generate(resolved, services.logger, {
            messages,
            signal,
            onToken: (token) => output.append(token),
          });
          await output.finish('\n');
        } catch (err) {
          const stopped = err instanceof LocalHostAiError && err.code === 'ABORTED';
          await output.finish(stopped ? '\n\n_Generation stopped._\n' : '\n');
          throw err;
        }
      },
      vscode.ProgressLocation.Window
    );
  } catch (err) {
    await handleExtensionError(err, services.logger);
  }
}

/**
 * Runs Refactor, Add Docstring, or Fix on a range and applies the result (with diff preview).
 * Without `target`, uses the active selection (Fix falls back to the problems at the cursor).
 */
export async function runEditAction(
  services: ExtensionServices,
  kind: EditActionKind,
  target?: { uri: vscode.Uri; range: vscode.Range }
): Promise<void> {
  let document: vscode.TextDocument;
  let range: vscode.Range;

  if (target) {
    document = await vscode.workspace.openTextDocument(target.uri);
    range = target.range;
  } else {
    const editor = requireEditor();
    if (!editor) {
      return;
    }
    document = editor.document;
    if (!editor.selection.isEmpty) {
      range = editor.selection;
    } else if (kind === 'fix') {
      const atCursor = vscode.languages
        .getDiagnostics(document.uri)
        .filter(
          (d) =>
            d.severity <= vscode.DiagnosticSeverity.Warning &&
            d.range.start.line <= editor.selection.active.line &&
            d.range.end.line >= editor.selection.active.line
        );
      if (atCursor.length === 0) {
        vscode.window.showInformationMessage(
          vscode.l10n.t('No problems at the cursor. Select code to fix, or place the cursor on an error.')
        );
        return;
      }
      range = atCursor.map((d) => d.range).reduce((a, b) => a.union(b));
    } else {
      vscode.window.showInformationMessage(vscode.l10n.t('Select some code first to run this LocalHost AI action.'));
      return;
    }
  }

  if (document.uri.scheme !== 'file' && document.uri.scheme !== 'untitled') {
    vscode.window.showInformationMessage(vscode.l10n.t('LocalHost AI can only edit files on disk or untitled files.'));
    return;
  }

  if (kind === 'fix') {
    range = await widenFixRange(document, range);
  }

  const resolved = await resolveActiveModel(services, { interactive: true });
  if (!resolved) {
    return;
  }

  const code = document.getText(range);
  const diagnostics = kind === 'fix' ? getDiagnosticSummaries(document, range) : [];
  const documentVersion = document.version;
  const title = EDIT_TITLES[kind];
  const outputTokens = editOutputTokens(resolved, estimateTokens(code));

  try {
    const messages = buildMessages(resolved, buildEditPrompt(kind, document.languageId, code, diagnostics), false, {
      outputTokens,
    });
    const output = await withCancellableProgress(
      `LocalHost AI: ${title} (${resolved.model.modelId})...`,
      (signal) =>
        generate(resolved, services.logger, {
          messages,
          signal,
          temperature: Math.min(resolved.params.temperature, 0.2),
          maxTokens: outputTokens,
          requireComplete: true,
        })
    );

    const replacement = extractCodeFromResponse(output);
    if (!replacement.trim()) {
      throw new LocalHostAiError('HTTP_ERROR', 'The local model returned an empty response.');
    }

    await applyEditWithPreview({
      document,
      range,
      newText: preserveTrailingNewline(code, replacement),
      documentVersion,
      originalText: code,
      title,
      preview: resolved.settings.previewEdits,
    });
  } catch (err) {
    await handleExtensionError(err, services.logger);
  }
}

/**
 * Generates unit tests for the selection (or whole file) into a new untitled editor.
 */
export async function runGenerateTests(services: ExtensionServices): Promise<void> {
  const editor = requireEditor();
  if (!editor) {
    return;
  }
  const resolved = await resolveActiveModel(services, { interactive: true });
  if (!resolved) {
    return;
  }

  const doc = editor.document;
  const code = editor.selection.isEmpty ? doc.getText() : doc.getText(editor.selection);
  if (!code.trim()) {
    vscode.window.showInformationMessage(vscode.l10n.t('There is no code to test.'));
    return;
  }

  const framework = await detectTestFramework(doc);
  const fileName = vscode.workspace.asRelativePath(doc.uri, false);
  const prompt = buildTestsPrompt(doc.languageId, fileName, code, framework);
  // Tests need the whole budget for output; skip open-file context.
  const messages = buildMessages(resolved, prompt, false);

  try {
    const output = await withCancellableProgress(
      `LocalHost AI: Generating tests (${resolved.model.modelId})...`,
      (signal) =>
        generate(resolved, services.logger, {
          messages,
          signal,
          maxTokens: editOutputTokens(resolved, estimateTokens(code)),
          requireComplete: true,
        })
    );
    const testCode = extractCodeFromResponse(output);
    if (!testCode.trim()) {
      throw new LocalHostAiError('HTTP_ERROR', 'The local model returned an empty response.');
    }
    const testDoc = await openTestDocument(doc, testCode);
    await vscode.window.showTextDocument(testDoc, { viewColumn: vscode.ViewColumn.Beside, preview: false });
  } catch (err) {
    await handleExtensionError(err, services.logger);
  }
}

/**
 * Opens generated tests as an unsaved file at the conventional path next to the source
 * (`foo.test.ts`, `test_foo.py`, `foo_test.go`, …), so Save puts them in the right place.
 * Never touches an existing file: falls back to a plain untitled editor.
 */
async function openTestDocument(source: vscode.TextDocument, content: string): Promise<vscode.TextDocument> {
  const target = source.uri.scheme === 'file' ? suggestTestFilePath(source.uri.fsPath, source.languageId) : undefined;
  if (target) {
    const uri = vscode.Uri.file(target);
    const exists = await vscode.workspace.fs.stat(uri).then(
      () => true,
      () => false
    );
    if (!exists) {
      const doc = await vscode.workspace.openTextDocument(uri.with({ scheme: 'untitled' }));
      const edit = new vscode.WorkspaceEdit();
      edit.insert(doc.uri, new vscode.Position(0, 0), content);
      if (await vscode.workspace.applyEdit(edit)) {
        return doc;
      }
    }
  }
  return vscode.workspace.openTextDocument({ language: source.languageId, content });
}

/**
 * Expands a diagnostic range to whole lines, or to the smallest enclosing function/method
 * when one exists and is small enough, so the model has room to make a real fix.
 */
async function widenFixRange(document: vscode.TextDocument, range: vscode.Range): Promise<vscode.Range> {
  const lineRange = expandToFullLines(document, range);
  try {
    const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[] | undefined>(
      'vscode.executeDocumentSymbolProvider',
      document.uri
    );
    const enclosing = findSmallestEnclosingCallable(symbols ?? [], lineRange);
    if (enclosing && enclosing.end.line - enclosing.start.line < MAX_FIX_SYMBOL_LINES) {
      return expandToFullLines(document, enclosing);
    }
  } catch {
    // Symbol providers are optional; fall back to whole lines.
  }
  return lineRange;
}

const CALLABLE_KINDS = new Set([
  vscode.SymbolKind.Function,
  vscode.SymbolKind.Method,
  vscode.SymbolKind.Constructor,
]);

function findSmallestEnclosingCallable(
  symbols: readonly vscode.DocumentSymbol[],
  range: vscode.Range
): vscode.Range | undefined {
  let best: vscode.Range | undefined;
  const visit = (list: readonly vscode.DocumentSymbol[]): void => {
    for (const symbol of list) {
      if (!symbol.range || !symbol.range.contains(range)) {
        continue;
      }
      if (CALLABLE_KINDS.has(symbol.kind)) {
        if (!best || best.contains(symbol.range)) {
          best = symbol.range;
        }
      }
      visit(symbol.children ?? []);
    }
  };
  visit(symbols);
  return best;
}

/** Keeps the original snippet's trailing newline so replacements don't merge lines. */
export function preserveTrailingNewline(original: string, replacement: string): string {
  const originalEndsWithNewline = /\r?\n$/.test(original);
  const replacementEndsWithNewline = /\r?\n$/.test(replacement);
  if (originalEndsWithNewline && !replacementEndsWithNewline) {
    return replacement + (original.endsWith('\r\n') ? '\r\n' : '\n');
  }
  if (!originalEndsWithNewline && replacementEndsWithNewline) {
    return replacement.replace(/\r?\n$/, '');
  }
  return replacement;
}
