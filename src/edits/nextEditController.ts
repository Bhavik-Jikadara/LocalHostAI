import * as vscode from 'vscode';
import { getConfiguredEndpoints, getSettings } from '../config/settings';
import { OpenAiCompatibleClient } from '../provider/openAiCompatibleClient';
import type { ExtensionServices } from '../services/llmSession';
import { reportEvent } from '../usage/usageStats';
import { isSensitiveFileName } from '../utils/sensitive';
import {
  buildNextEditMessages,
  lineHunk,
  parseNextEditReply,
  proposeHunk,
  recordEdit,
  type EditRecord,
  type NextEditHunk,
} from './nextEdit';

const CONTEXT_KEY = 'localhostAI.nextEditVisible';
const WINDOW_RADIUS = 20;
const MAX_DOC_CHARS = 300_000;

interface Suggestion {
  editor: vscode.TextEditor;
  version: number;
  hunk: NextEditHunk;
}

/**
 * Next-edit suggestions (opt-in, `localhostAI.nextEdit.enabled`): after a pause in editing, asks
 * the model for the follow-up edit and shows it on the affected lines. Tab applies it, Esc hides it.
 */
export class NextEditController implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly removedDecoration = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('diffEditor.removedTextBackground'),
    isWholeLine: true,
  });
  private readonly hintDecoration = vscode.window.createTextEditorDecorationType({
    after: {
      color: new vscode.ThemeColor('editorGhostText.foreground'),
      margin: '0 0 0 2em',
      fontStyle: 'italic',
    },
  });
  /** Per document: text before the latest change, and the recent edits. */
  private readonly snapshots = new Map<string, string>();
  private readonly history = new Map<string, EditRecord[]>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private abort: AbortController | undefined;
  private suggestion: Suggestion | undefined;

  constructor(private readonly services: ExtensionServices) {
    this.disposables.push(
      this.removedDecoration,
      this.hintDecoration,
      vscode.workspace.onDidChangeTextDocument((e) => this.onChange(e)),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        this.snapshots.delete(doc.uri.toString());
        this.history.delete(doc.uri.toString());
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        this.clear();
        if (editor) {
          this.snapshot(editor.document);
        }
      }),
      vscode.commands.registerCommand('localhostAI.acceptNextEdit', () => this.accept()),
      vscode.commands.registerCommand('localhostAI.dismissNextEdit', () => this.clear()),
      vscode.commands.registerCommand('localhostAI.toggleNextEdit', async () => {
        const cfg = vscode.workspace.getConfiguration('localhostAI');
        const next = !cfg.get<boolean>('nextEdit.enabled', false);
        await cfg.update('nextEdit.enabled', next, vscode.ConfigurationTarget.Global);
        vscode.window.setStatusBarMessage(vscode.l10n.t('LocalHost AI: next-edit suggestions {0}', next ? 'on' : 'off'), 3000);
        if (!next) {
          this.clear();
        }
      })
    );
    if (vscode.window.activeTextEditor) {
      this.snapshot(vscode.window.activeTextEditor.document);
    }
  }

  private enabled(): boolean {
    return vscode.workspace.getConfiguration('localhostAI').get<boolean>('nextEdit.enabled', false);
  }

  private snapshot(doc: vscode.TextDocument): void {
    if (doc.uri.scheme === 'file' && doc.getText().length <= MAX_DOC_CHARS) {
      this.snapshots.set(doc.uri.toString(), doc.getText());
    }
  }

  private onChange(e: vscode.TextDocumentChangeEvent): void {
    const editor = vscode.window.activeTextEditor;
    if (e.contentChanges.length === 0 || !editor || editor.document !== e.document) {
      return;
    }
    const key = e.document.uri.toString();
    const previous = this.snapshots.get(key);
    this.snapshot(e.document);
    this.clear();
    if (!this.enabled() || previous === undefined || isSensitiveFileName(e.document.fileName)) {
      return;
    }
    const beforeLines = previous.split(/\r?\n/);
    const afterLines = e.document.getText().split(/\r?\n/);
    const hunk = lineHunk(beforeLines, afterLines);
    if (!hunk) {
      return;
    }
    // A huge change (paste, format, git checkout) says nothing about the next edit.
    if (hunk.beforeEnd - hunk.start > 30 || hunk.afterEnd - hunk.start > 30) {
      this.history.delete(key);
      return;
    }
    this.history.set(
      key,
      recordEdit(this.history.get(key) ?? [], {
        line: hunk.start,
        before: beforeLines.slice(hunk.start, hunk.beforeEnd),
        after: afterLines.slice(hunk.start, hunk.afterEnd),
      })
    );
    const delay = vscode.workspace.getConfiguration('localhostAI').get<number>('nextEdit.debounceMs', 800);
    this.timer = setTimeout(() => void this.predict(editor, e.document.version), Math.max(200, delay));
  }

  private async predict(editor: vscode.TextEditor, version: number): Promise<void> {
    const doc = editor.document;
    if (doc.version !== version || vscode.window.activeTextEditor !== editor) {
      return;
    }
    const edits = this.history.get(doc.uri.toString()) ?? [];
    if (edits.length === 0) {
      return;
    }
    const model = this.model();
    if (!model) {
      return;
    }
    const cursor = editor.selection.active;
    const start = Math.max(0, cursor.line - WINDOW_RADIUS);
    const end = Math.min(doc.lineCount, cursor.line + WINDOW_RADIUS + 1);
    const windowLines: string[] = [];
    for (let i = start; i < end; i++) {
      windowLines.push(doc.lineAt(i).text);
    }

    const controller = new AbortController();
    this.abort = controller;
    try {
      const client = new OpenAiCompatibleClient(model.endpoint, this.services.logger);
      const result = await client.streamChat(
        {
          model: model.id,
          messages: buildNextEditMessages({
            path: vscode.workspace.asRelativePath(doc.uri, false),
            languageId: doc.languageId,
            edits,
            windowLines,
            windowStart: start,
            cursor: { line: cursor.line - start, character: cursor.character },
          }),
          temperature: 0,
          maxTokens: Math.min(2048, Math.ceil(windowLines.join('\n').length / 2.5) + 128),
          signal: controller.signal,
          timeoutMs: Math.min(getSettings().requestTimeoutMs, 30000),
        },
        { onToken: () => undefined }
      );
      if (controller.signal.aborted || doc.version !== version || vscode.window.activeTextEditor !== editor) {
        return;
      }
      const rewritten = result.truncated ? undefined : parseNextEditReply(result.content);
      const hunk = rewritten && proposeHunk(windowLines, start, rewritten, edits);
      if (hunk) {
        this.show({ editor, version, hunk });
      }
    } catch (err) {
      this.services.logger.debug(`Next-edit suggestion skipped: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (this.abort === controller) {
        this.abort = undefined;
      }
    }
  }

  /** `nextEdit.model` when set and installed, else the active chat model. */
  private model(): { id: string; endpoint: NonNullable<ReturnType<typeof getConfiguredEndpoints>[number]> } | undefined {
    const configured = vscode.workspace.getConfiguration('localhostAI').get<string>('nextEdit.model', '').trim();
    const all = this.services.modelInfo.chatModels();
    const chosen =
      (configured &&
        (all.find((m) => `${m.providerId}:${m.id}` === configured) ?? all.find((m) => m.id === configured))) ||
      undefined;
    const active = this.services.registry.getActiveModel();
    const providerId = chosen?.providerId ?? active?.providerId;
    const id = chosen?.id ?? active?.modelId;
    const endpoint = getConfiguredEndpoints().find((ep) => ep.id === providerId);
    return id && endpoint ? { id, endpoint } : undefined;
  }

  private show(suggestion: Suggestion): void {
    this.suggestion = suggestion;
    const { editor, hunk } = suggestion;
    const doc = editor.document;
    const removed: vscode.Range[] = [];
    for (let line = hunk.startLine; line < hunk.endLine; line++) {
      removed.push(doc.lineAt(line).range);
    }
    const first = hunk.newLines.find((l) => l.trim())?.trim() ?? '';
    const preview = first.length > 80 ? `${first.slice(0, 77)}…` : first;
    const more = hunk.newLines.length > 1 ? `  (+${hunk.newLines.length - 1} more line${hunk.newLines.length === 2 ? '' : 's'})` : '';
    const label =
      hunk.newLines.length === 0
        ? '⇥ Tab: delete these lines · Esc: dismiss'
        : `⇥ Tab: ${hunk.endLine > hunk.startLine ? 'change to' : 'insert'} ${preview}${more} · Esc: dismiss`;
    // Insertions hang off the line above (or the first line of the file).
    const anchorLine = hunk.endLine > hunk.startLine ? hunk.startLine : Math.max(0, hunk.startLine - 1);
    const hover = new vscode.MarkdownString();
    hover.appendMarkdown('**Suggested next edit** (Tab to apply, Esc to dismiss)\n');
    hover.appendCodeblock(hunk.newLines.join('\n') || '(delete lines)', doc.languageId);
    editor.setDecorations(this.removedDecoration, removed);
    editor.setDecorations(this.hintDecoration, [
      {
        range: doc.lineAt(Math.min(anchorLine, doc.lineCount - 1)).range,
        hoverMessage: hover,
        renderOptions: { after: { contentText: label } },
      },
    ]);
    void vscode.commands.executeCommand('setContext', CONTEXT_KEY, true);
  }

  private async accept(): Promise<void> {
    const s = this.suggestion;
    if (!s) {
      return;
    }
    const doc = s.editor.document;
    if (doc.version !== s.version) {
      this.clear();
      return;
    }
    this.clear();
    const { hunk } = s;
    const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    let range: vscode.Range;
    let text: string;
    if (hunk.endLine > hunk.startLine) {
      range = new vscode.Range(hunk.startLine, 0, hunk.endLine - 1, doc.lineAt(hunk.endLine - 1).text.length);
      text = hunk.newLines.join(eol);
      if (hunk.newLines.length === 0) {
        // Delete the lines including their line break.
        range =
          hunk.endLine < doc.lineCount
            ? new vscode.Range(hunk.startLine, 0, hunk.endLine, 0)
            : new vscode.Range(
                Math.max(0, hunk.startLine - 1),
                hunk.startLine > 0 ? doc.lineAt(hunk.startLine - 1).text.length : 0,
                hunk.endLine - 1,
                doc.lineAt(hunk.endLine - 1).text.length
              );
        text = '';
      }
    } else {
      // Pure insertion before line `startLine`.
      range = new vscode.Range(hunk.startLine, 0, hunk.startLine, 0);
      text = hunk.newLines.join(eol) + eol;
      if (hunk.startLine >= doc.lineCount) {
        const last = doc.lineAt(doc.lineCount - 1);
        range = new vscode.Range(last.range.end, last.range.end);
        text = eol + hunk.newLines.join(eol);
      }
    }
    try {
      const ok = await s.editor.edit((b) => b.replace(range, text));
      if (ok) {
        reportEvent('nextEditAccepted');
        const lastLine = Math.min(doc.lineCount - 1, hunk.startLine + Math.max(0, hunk.newLines.length - 1));
        const pos = new vscode.Position(lastLine, doc.lineAt(lastLine).text.length);
        s.editor.selection = new vscode.Selection(pos, pos);
        s.editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      }
    } finally {
      this.snapshot(doc);
    }
  }

  /** Hides the suggestion and cancels any pending prediction. */
  private clear(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.abort?.abort();
    this.abort = undefined;
    if (this.suggestion) {
      this.suggestion.editor.setDecorations(this.removedDecoration, []);
      this.suggestion.editor.setDecorations(this.hintDecoration, []);
      this.suggestion = undefined;
      void vscode.commands.executeCommand('setContext', CONTEXT_KEY, false);
    }
  }

  public dispose(): void {
    this.clear();
    this.disposables.forEach((d) => d.dispose());
  }
}
