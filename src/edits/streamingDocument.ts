import * as vscode from 'vscode';

const FLUSH_INTERVAL_MS = 75;

/**
 * An untitled document opened beside the editor that text can be streamed into.
 * Appends are buffered and flushed on a short timer so token-by-token streaming
 * does not flood the editor with one edit per token.
 */
export class StreamingDocument {
  private buffer = '';
  private timer: NodeJS.Timeout | undefined;
  private chain: Promise<void> = Promise.resolve();
  private closed = false;

  private constructor(public readonly document: vscode.TextDocument) {}

  public static async open(options: {
    language: string;
    initialContent?: string;
    viewColumn?: vscode.ViewColumn;
  }): Promise<StreamingDocument> {
    const document = await vscode.workspace.openTextDocument({
      language: options.language,
      content: options.initialContent ?? '',
    });
    await vscode.window.showTextDocument(document, {
      viewColumn: options.viewColumn ?? vscode.ViewColumn.Beside,
      preview: false,
      preserveFocus: true,
    });
    return new StreamingDocument(document);
  }

  /** True once the user closed the document; further appends are ignored. */
  public get isClosed(): boolean {
    return this.closed || this.document.isClosed;
  }

  public append(text: string): void {
    if (!text || this.isClosed) {
      return;
    }
    this.buffer += text;
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.scheduleFlush();
      }, FLUSH_INTERVAL_MS);
    }
  }

  /** Flushes any buffered text and waits until all edits are applied. */
  public async finish(trailer = ''): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.buffer += trailer;
    this.scheduleFlush();
    await this.chain;
  }

  private scheduleFlush(): void {
    const text = this.buffer;
    this.buffer = '';
    if (!text) {
      return;
    }
    this.chain = this.chain.then(async () => {
      if (this.isClosed) {
        this.closed = true;
        return;
      }
      const doc = this.document;
      const end = doc.lineAt(doc.lineCount - 1).range.end;
      const edit = new vscode.WorkspaceEdit();
      edit.insert(doc.uri, end, text);
      const ok = await vscode.workspace.applyEdit(edit);
      if (!ok) {
        this.closed = true;
      }
    });
  }
}
