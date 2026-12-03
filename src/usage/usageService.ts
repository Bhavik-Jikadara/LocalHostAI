import * as vscode from 'vscode';
import { addEvent, addRequest, summarize, usageHooks, type DayStats } from './usageStats';
import { renderUsageHtml } from './usageView';

const STORAGE_KEY = 'localhostAI.usage.v1';

/**
 * Keeps local usage statistics in VS Code's global storage (never sent anywhere) and shows them
 * in a panel. Off with `localhostAI.usageStats.enabled`.
 */
export class UsageService implements vscode.Disposable {
  private days: DayStats[];
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private panel: vscode.WebviewPanel | undefined;
  private rangeDays = 30;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly memento: vscode.Memento) {
    this.days = memento.get<DayStats[]>(STORAGE_KEY, []);
    usageHooks.onRequest = (record) => {
      if (this.enabled()) {
        this.days = addRequest(this.days, record);
        this.changed();
      }
    };
    usageHooks.onEvent = (name, amount) => {
      if (this.enabled()) {
        this.days = addEvent(this.days, name, amount);
        this.changed();
      }
    };
    this.disposables.push(
      vscode.commands.registerCommand('localhostAI.showUsage', (range?: unknown) => this.show(range)),
      vscode.commands.registerCommand('localhostAI.clearUsage', () => this.clear()),
      vscode.commands.registerCommand('localhostAI.usage.inlineAccepted', (chars?: unknown) => {
        if (this.enabled()) {
          this.days = addEvent(this.days, 'inlineAccepted');
          this.days = addEvent(this.days, 'inlineAcceptedChars', typeof chars === 'number' ? chars : 0);
          this.changed();
        }
      })
    );
  }

  private enabled(): boolean {
    return vscode.workspace.getConfiguration('localhostAI').get<boolean>('usageStats.enabled', true);
  }

  private changed(): void {
    if (!this.saveTimer) {
      this.saveTimer = setTimeout(() => {
        this.saveTimer = undefined;
        void this.memento.update(STORAGE_KEY, this.days);
        this.render();
      }, 2000);
    }
  }

  private show(range?: unknown): void {
    if (typeof range === 'number' && [7, 30, 90].includes(range)) {
      this.rangeDays = range;
    }
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel(
        'localhostAI.usage',
        'LocalHost AI Usage',
        vscode.ViewColumn.Active,
        { enableScripts: false, enableCommandUris: ['localhostAI.showUsage', 'localhostAI.clearUsage'] }
      );
      this.panel.iconPath = new vscode.ThemeIcon('graph');
      this.panel.onDidDispose(() => (this.panel = undefined));
    } else {
      this.panel.reveal();
    }
    this.render();
  }

  private render(): void {
    if (this.panel) {
      this.panel.webview.html = renderUsageHtml(summarize(this.days, this.rangeDays), this.panel.webview.cspSource);
    }
  }

  private async clear(): Promise<void> {
    const ok = await vscode.window.showWarningMessage(
      vscode.l10n.t('Delete all LocalHost AI usage statistics on this computer?'),
      { modal: true },
      'Delete'
    );
    if (ok) {
      this.days = [];
      await this.memento.update(STORAGE_KEY, []);
      this.render();
    }
  }

  public dispose(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      void this.memento.update(STORAGE_KEY, this.days);
    }
    usageHooks.onRequest = undefined;
    usageHooks.onEvent = undefined;
    this.panel?.dispose();
    this.disposables.forEach((d) => d.dispose());
  }
}
