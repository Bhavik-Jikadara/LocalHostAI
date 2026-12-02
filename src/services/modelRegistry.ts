import * as vscode from 'vscode';
import { getConfiguredEndpoints } from '../config/settings';
import { isEmbeddingModelName } from '../provider/capabilities';
import type { DiscoveredModel, ProviderId, ServerEndpoint } from '../provider/types';
import type { ServerDiscoveryService } from './serverDiscovery';

const ACTIVE_MODEL_STORAGE_KEY = 'localhostAI.activeModel';

export interface ActiveModelSelection {
  providerId: ProviderId;
  providerLabel: string;
  modelId: string;
  baseUrl: string;
}

const PREFERRED_DEFAULT_MODELS = [
  'qwen2.5-coder:7b',
  'qwen2.5-coder',
  'codellama:7b',
  'deepseek-coder',
];

/**
 * Tracks the currently selected local model across sessions and falls back to
 * zero-config auto-selection when servers are detected.
 */
export class ModelRegistry implements vscode.Disposable {
  private readonly onDidChangeActiveModelEmitter = new vscode.EventEmitter<
    ActiveModelSelection | undefined
  >();
  public readonly onDidChangeActiveModel = this.onDidChangeActiveModelEmitter.event;

  private activeModel: ActiveModelSelection | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly discovery: ServerDiscoveryService
  ) {
    this.activeModel = this.context.globalState.get<ActiveModelSelection>(
      ACTIVE_MODEL_STORAGE_KEY
    );

    this.discovery.onDidChange(() => {
      void this.reconcileWithDiscovery();
    });
  }

  public getActiveModel(): ActiveModelSelection | undefined {
    return this.activeModel;
  }

  public async setActiveModel(model: DiscoveredModel): Promise<void> {
    const selection: ActiveModelSelection = {
      providerId: model.providerId,
      providerLabel: model.providerLabel,
      modelId: model.id,
      baseUrl: model.baseUrl,
    };
    this.activeModel = selection;
    await this.context.globalState.update(ACTIVE_MODEL_STORAGE_KEY, selection);
    this.onDidChangeActiveModelEmitter.fire(this.activeModel);
  }

  public async clearActiveModel(): Promise<void> {
    this.activeModel = undefined;
    await this.context.globalState.update(ACTIVE_MODEL_STORAGE_KEY, undefined);
    this.onDidChangeActiveModelEmitter.fire(undefined);
  }

  /**
   * Resolves the ServerEndpoint for the currently selected model using live settings
   * (so URL edits take effect immediately even if the model was saved earlier).
   */
  public resolveActiveEndpoint(): ServerEndpoint | undefined {
    if (!this.activeModel) {
      return undefined;
    }
    const configured = getConfiguredEndpoints();
    return (
      configured.find((ep) => ep.id === this.activeModel?.providerId) ?? {
        id: this.activeModel.providerId,
        label: this.activeModel.providerLabel,
        baseUrl: this.activeModel.baseUrl,
      }
    );
  }

  public dispose(): void {
    this.onDidChangeActiveModelEmitter.dispose();
  }

  private async reconcileWithDiscovery(): Promise<void> {
    const allModels = this.discovery.getAllModels();
    if (allModels.length === 0) {
      // Keep stored preference when servers are temporarily offline, just notify listeners to refresh UI.
      this.onDidChangeActiveModelEmitter.fire(this.activeModel);
      return;
    }

    if (this.activeModel) {
      const stillExists = allModels.find(
        (m) => m.providerId === this.activeModel?.providerId && m.id === this.activeModel?.modelId
      );
      if (stillExists) {
        if (stillExists.baseUrl !== this.activeModel.baseUrl) {
          await this.setActiveModel(stillExists);
        } else {
          this.onDidChangeActiveModelEmitter.fire(this.activeModel);
        }
        return;
      }
    }

    const preferred = pickDefaultModel(allModels);
    if (preferred) {
      await this.setActiveModel(preferred);
    }
  }
}

function pickDefaultModel(allModels: DiscoveredModel[]): DiscoveredModel | undefined {
  // Never auto-select an embedding model: it cannot chat.
  const models = allModels.filter((m) => !isEmbeddingModelName(m.id));
  for (const hint of PREFERRED_DEFAULT_MODELS) {
    const match = models.find((m) => m.id.toLowerCase().includes(hint));
    if (match) {
      return match;
    }
  }
  return models[0];
}
