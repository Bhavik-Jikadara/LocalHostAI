import * as vscode from 'vscode';
import { getSettings } from '../config/settings';

/**
 * A small status bar toggle showing whether inline (FIM) completions are on.
 */
export class InlineCompletionStatus implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly subscription: vscode.Disposable;

  constructor() {
    this.item = vscode.window.createStatusBarItem('localhostAI.inlineStatus', vscode.StatusBarAlignment.Right, 99);
    this.item.name = 'LocalHost AI Inline Completions';
    this.item.command = 'localhostAI.toggleInlineCompletions';
    this.subscription = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('localhostAI.inlineCompletions.enabled')) {
        this.render();
      }
    });
    this.render();
    this.item.show();
  }

  private render(): void {
    const enabled = getSettings().inlineCompletions.enabled;
    this.item.text = enabled ? '$(sparkle) Inline' : '$(circle-slash) Inline';
    this.item.tooltip = enabled
      ? 'LocalHost AI inline completions: on (click to turn off)'
      : 'LocalHost AI inline completions: off (click to turn on)';
  }

  public dispose(): void {
    this.subscription.dispose();
    this.item.dispose();
  }
}
