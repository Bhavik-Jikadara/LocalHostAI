import * as vscode from 'vscode';
import { getSettings } from '../config/settings';
import { fetchModelContextLength } from '../provider/modelInfo';
import type { ActiveModelSelection, ModelRegistry } from './modelRegistry';
import type { Logger } from '../utils/logger';

/**
 * Caches per-model context windows read from the server's native API.
 * Lookups are synchronous; detection runs in the background when the active model changes.
 */
export class ModelInfoService implements vscode.Disposable {
  private readonly contextLengths = new Map<string, number | undefined>();
  private readonly inFlight = new Map<string, Promise<number | undefined>>();
  private readonly subscription: vscode.Disposable;

  constructor(
    private readonly registry: ModelRegistry,
    private readonly logger: Logger
  ) {
    this.subscription = registry.onDidChangeActiveModel((model) => {
      if (model) {
        void this.ensureDetected(model);
      }
    });
  }

  /** Returns the cached context length, or undefined when unknown or detection is disabled. */
  public getDetectedContextLength(providerId: string, modelId: string): number | undefined {
    if (!getSettings().autoDetectContextLength) {
      return undefined;
    }
    return this.contextLengths.get(`${providerId}:${modelId}`);
  }

  /** Detects (once) and caches the active model's context length. */
  public async ensureDetected(model: ActiveModelSelection): Promise<number | undefined> {
    if (!getSettings().autoDetectContextLength) {
      return undefined;
    }
    const key = `${model.providerId}:${model.modelId}`;
    if (this.contextLengths.has(key)) {
      return this.contextLengths.get(key);
    }
    const pending = this.inFlight.get(key);
    if (pending) {
      return pending;
    }

    const endpoint = this.registry.resolveActiveEndpoint();
    if (!endpoint || endpoint.id !== model.providerId) {
      return undefined;
    }

    const promise = fetchModelContextLength(endpoint, model.modelId).then((length) => {
      this.contextLengths.set(key, length);
      this.inFlight.delete(key);
      if (length) {
        this.logger.info(`Detected context window for ${key}: ${length} tokens`);
      }
      return length;
    });
    this.inFlight.set(key, promise);
    return promise;
  }

  /** Forget cached values, e.g. after a server refresh where models may have been reloaded. */
  public clear(): void {
    this.contextLengths.clear();
  }

  public dispose(): void {
    this.subscription.dispose();
  }
}
