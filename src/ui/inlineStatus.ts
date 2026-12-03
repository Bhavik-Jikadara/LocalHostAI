import * as vscode from 'vscode';
import { getSettings } from '../config/settings';
import type { LocalHostInlineCompletionProvider } from '../completions/inlineCompletionProvider';

/**
 * A status bar toggle showing whether inline (FIM) completions are on, and with which model.
 */
export class InlineCompletionStatus implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly subscriptions: vscode.Disposable[] = [];

  constructor(private readonly provider: LocalHostInlineCompletionProvider) {
    this.item = vscode.window.createStatusBarItem('localhostAI.inlineStatus', vscode.StatusBarAlignment.Right, 99);
    this.item.name = 'LocalHost AI Inline Completions';
    this.item.command = 'localhostAI.toggleInlineCompletions';
    this.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('localhostAI.inlineCompletions')) {
          this.render();
        }
      }),
      provider.onDidChangeModel(() => this.render())
    );
    this.render();
    this.item.show();
  }

  private render(): void {
    const enabled = getSettings().inlineCompletions.enabled;
    const model = this.provider.completionModel();
    const tooltip = new vscode.MarkdownString(undefined, true);
    tooltip.isTrusted = { enabledCommands: ['localhostAI.toggleInlineCompletions', 'localhostAI.selectCompletionModel'] };
    if (!enabled) {
      this.item.text = '$(circle-slash) Inline';
      tooltip.appendMarkdown('LocalHost AI inline completions: **off**\n\n[Turn on](command:localhostAI.toggleInlineCompletions)');
    } else if (!model) {
      this.item.text = '$(warning) Inline';
      tooltip.appendMarkdown(
        'LocalHost AI inline completions: **no autocomplete model**.\n\n' +
          'None of the installed models supports fill-in-the-middle. Try `ollama pull qwen2.5-coder:1.5b`.\n\n' +
          '[Choose model](command:localhostAI.selectCompletionModel) · [Turn off](command:localhostAI.toggleInlineCompletions)'
      );
    } else {
      this.item.text = '$(sparkle) Inline';
      tooltip.appendMarkdown(
        `LocalHost AI inline completions: **on**\n\nModel: \`${model.id}\` (${model.providerLabel})\n\n` +
          '[Choose model](command:localhostAI.selectCompletionModel) · [Turn off](command:localhostAI.toggleInlineCompletions)'
      );
    }
    this.item.tooltip = tooltip;
  }

  public dispose(): void {
    this.subscriptions.forEach((s) => s.dispose());
    this.item.dispose();
  }
}
