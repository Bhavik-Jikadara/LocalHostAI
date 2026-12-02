import * as vscode from 'vscode';
import type { ModelRegistry } from '../services/modelRegistry';
import type { ServerDiscoveryService } from '../services/serverDiscovery';

/**
 * Manages the bottom-right status bar indicator showing the active server and model
 * (e.g. "$(hubot) Ollama: qwen2.5-coder:7b") and server availability tooltip.
 */
export class StatusBarController implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly discovery: ServerDiscoveryService,
    private readonly registry: ModelRegistry
  ) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.item.command = 'localhostAI.selectModel';
    this.item.name = 'LocalHost AI Model';

    this.disposables.push(
      this.item,
      this.discovery.onDidChange(() => this.render()),
      this.registry.onDidChangeActiveModel(() => this.render())
    );

    this.render();
    this.item.show();
  }

  public render(): void {
    const active = this.registry.getActiveModel();
    const statuses = this.discovery.getStatuses();
    const anyOnline = statuses.some((s) => s.state === 'online');
    const totalModels = this.discovery.getAllModels().length;

    if (active) {
      const activeServerOnline = statuses.some(
        (s) => s.endpoint.id === active.providerId && s.state === 'online'
      );
      const icon = activeServerOnline || statuses.length === 0 ? '$(hubot)' : '$(warning)';
      this.item.text = `${icon} ${active.providerLabel}: ${active.modelId}`;
    } else if (statuses.length > 0 && !anyOnline) {
      this.item.text = '$(warning) LocalHost AI: Offline';
    } else if (anyOnline && totalModels === 0) {
      this.item.text = '$(hubot) LocalHost AI: No Models';
    } else {
      this.item.text = '$(hubot) LocalHost AI: Select Model';
    }

    const tooltip = new vscode.MarkdownString(undefined, true);
    tooltip.isTrusted = false;
    tooltip.appendMarkdown('**LocalHost AI**\n\n');

    if (active) {
      tooltip.appendMarkdown(`Active model: \`${active.providerLabel}: ${active.modelId}\`\n\n`);
    }

    if (statuses.length === 0) {
      tooltip.appendMarkdown('Probing local servers...');
    } else {
      for (const s of statuses) {
        const dot = s.state === 'online' ? '● Online' : '○ Offline';
        const count = s.state === 'online' ? ` (${s.models.length} models)` : '';
        tooltip.appendMarkdown(`- **${s.endpoint.label}** (\`${s.endpoint.baseUrl}\`): ${dot}${count}\n`);
      }
    }

    tooltip.appendMarkdown('\nClick to switch model or refresh servers.');
    this.item.tooltip = tooltip;
  }

  public dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
