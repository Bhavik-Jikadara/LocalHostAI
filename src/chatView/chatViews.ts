import * as vscode from 'vscode';
import type { ChatEngine, ChatSession } from './chatEngine';
import { buildChatHtml, chatWebviewOptions } from './webviewHtml';

export const CHAT_VIEW_ID = 'localhostAI.chatView';
export const CHAT_PANEL_TYPE = 'localhostAI.chatPanel';

/**
 * Hosts the chat UI in the LocalHost AI sidebar and in editor tabs.
 */
export class ChatViewManager implements vscode.WebviewViewProvider, vscode.WebviewPanelSerializer, vscode.Disposable {
  private sidebarSession: ChatSession | undefined;
  private sidebarWaiters: Array<(session: ChatSession) => void> = [];
  private readonly panels = new Set<vscode.WebviewPanel>();

  constructor(
    private readonly engine: ChatEngine,
    private readonly extensionUri: vscode.Uri
  ) {}

  public register(): vscode.Disposable[] {
    return [
      vscode.window.registerWebviewViewProvider(CHAT_VIEW_ID, this, {
        webviewOptions: { retainContextWhenHidden: true },
      }),
      vscode.window.registerWebviewPanelSerializer(CHAT_PANEL_TYPE, this),
    ];
  }

  // Sidebar ------------------------------------------------------------------------------------

  public resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = chatWebviewOptions(this.extensionUri);
    view.webview.html = buildChatHtml(view.webview, this.extensionUri);
    const session = this.engine.createSession(view.webview, false);
    this.sidebarSession = session;
    view.onDidDispose(() => {
      session.dispose();
      if (this.sidebarSession === session) {
        this.sidebarSession = undefined;
      }
    });
    const waiters = this.sidebarWaiters;
    this.sidebarWaiters = [];
    waiters.forEach((resolve) => resolve(session));
  }

  /**
   * Reveals the sidebar chat and returns its session once the view exists, or undefined if it
   * did not appear within 10 seconds (for example when the view was removed from the layout).
   */
  public async showSidebar(): Promise<ChatSession | undefined> {
    await vscode.commands.executeCommand(`${CHAT_VIEW_ID}.focus`);
    if (this.sidebarSession) {
      return this.sidebarSession;
    }
    return new Promise<ChatSession | undefined>((resolve) => {
      const waiter = (session: ChatSession): void => {
        clearTimeout(timer);
        resolve(session);
      };
      const timer = setTimeout(() => {
        this.sidebarWaiters = this.sidebarWaiters.filter((w) => w !== waiter);
        this.engine.services.logger.warn('The LocalHost AI chat view did not open.');
        resolve(undefined);
      }, 10_000);
      this.sidebarWaiters.push(waiter);
    });
  }

  // Editor tabs --------------------------------------------------------------------------------

  public openPanel(conversationId?: string): void {
    const panel = vscode.window.createWebviewPanel(
      CHAT_PANEL_TYPE,
      'LocalHost AI Chat',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false },
      { ...chatWebviewOptions(this.extensionUri), retainContextWhenHidden: true }
    );
    this.attachPanel(panel, conversationId);
  }

  public async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: unknown): Promise<void> {
    const conversationId =
      state && typeof state === 'object' && typeof (state as { conversationId?: unknown }).conversationId === 'string'
        ? (state as { conversationId: string }).conversationId
        : undefined;
    panel.webview.options = chatWebviewOptions(this.extensionUri);
    this.attachPanel(panel, conversationId);
  }

  private attachPanel(panel: vscode.WebviewPanel, conversationId?: string): void {
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'media', 'icon.png');
    panel.webview.html = buildChatHtml(panel.webview, this.extensionUri);
    const session = this.engine.createSession(panel.webview, true, conversationId);
    this.panels.add(panel);
    // The tab shows the conversation's title, like the history list.
    const updateTitle = (): void => {
      const title = this.engine.store.get(session.conversationId)?.title;
      panel.title = title && title !== 'New chat' ? truncateTitle(title) : 'LocalHost AI Chat';
    };
    updateTitle();
    const subscriptions = [
      session.onDidChangeConversation(updateTitle),
      this.engine.store.onDidChange((id) => {
        if (id === session.conversationId) {
          updateTitle();
        }
      }),
    ];
    panel.onDidDispose(() => {
      subscriptions.forEach((s) => s.dispose());
      session.dispose();
      this.panels.delete(panel);
    });
  }

  public dispose(): void {
    for (const panel of this.panels) {
      panel.dispose();
    }
  }
}

function truncateTitle(title: string): string {
  return title.length > 40 ? `${title.slice(0, 39)}…` : title;
}
