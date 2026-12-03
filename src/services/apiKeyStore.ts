import * as vscode from 'vscode';
import { setSecretCustomServerApiKey } from '../config/settings';
import type { Logger } from '../utils/logger';

const SECRET_KEY = 'localhostAI.customServerApiKey';

/**
 * Keeps the custom server's API key in VS Code SecretStorage (OS keychain) instead of
 * plain-text settings.json, and mirrors it into the synchronous settings cache.
 */
export class ApiKeyStore implements vscode.Disposable {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChange = this.onDidChangeEmitter.event;
  private readonly subscription: vscode.Disposable;

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly logger: Logger
  ) {
    this.subscription = secrets.onDidChange(async (event) => {
      if (event.key === SECRET_KEY) {
        await this.load();
        this.onDidChangeEmitter.fire();
      }
    });
  }

  public async load(): Promise<void> {
    try {
      setSecretCustomServerApiKey(await this.secrets.get(SECRET_KEY));
    } catch (err) {
      this.logger.warn(`Could not read API key from SecretStorage: ${String(err)}`);
    }
  }

  public async hasKey(): Promise<boolean> {
    return Boolean(await this.secrets.get(SECRET_KEY));
  }

  /** Command: prompt for the key, store it securely, and offer to remove a plain-text copy. */
  public async promptAndStore(): Promise<void> {
    const value = await vscode.window.showInputBox({
      title: vscode.l10n.t('LocalHost AI: Custom Server API Key'),
      prompt: vscode.l10n.t('Stored in your OS keychain via VS Code SecretStorage. Sent only to localhostAI.customServerUrl.'),
      password: true,
      ignoreFocusOut: true,
    });
    if (value === undefined) {
      return;
    }
    if (!value.trim()) {
      await this.clear();
      return;
    }

    await this.secrets.store(SECRET_KEY, value.trim());
    setSecretCustomServerApiKey(value.trim());
    this.onDidChangeEmitter.fire();

    const cfg = vscode.workspace.getConfiguration('localhostAI');
    const inspected = cfg.inspect<string>('customServerApiKey');
    const hasPlainText = Boolean(
      inspected?.globalValue || inspected?.workspaceValue || inspected?.workspaceFolderValue
    );
    if (hasPlainText) {
      const choice = await vscode.window.showInformationMessage(
        vscode.l10n.t('API key saved securely. Remove the plain-text copy from localhostAI.customServerApiKey?'),
        'Remove',
        'Keep'
      );
      if (choice === 'Remove') {
        await removePlainTextKey(cfg);
      }
    } else {
      vscode.window.showInformationMessage(vscode.l10n.t('LocalHost AI: API key saved securely.'));
    }
  }

  public async clear(): Promise<void> {
    await this.secrets.delete(SECRET_KEY);
    setSecretCustomServerApiKey(undefined);
    this.onDidChangeEmitter.fire();
    vscode.window.showInformationMessage(vscode.l10n.t('LocalHost AI: Stored API key removed.'));
  }

  public dispose(): void {
    this.subscription.dispose();
    this.onDidChangeEmitter.dispose();
  }
}

async function removePlainTextKey(cfg: vscode.WorkspaceConfiguration): Promise<void> {
  const targets = [
    vscode.ConfigurationTarget.Global,
    vscode.ConfigurationTarget.Workspace,
    vscode.ConfigurationTarget.WorkspaceFolder,
  ];
  for (const target of targets) {
    try {
      await cfg.update('customServerApiKey', undefined, target);
    } catch {
      // Target may not exist (e.g. no workspace folder open).
    }
  }
}
