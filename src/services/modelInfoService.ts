import * as vscode from 'vscode';
import { getSettings } from '../config/settings';
import {
  effectiveContextLength,
  fetchServerCapabilities,
  guessCapabilitiesFromName,
  rankToolModels,
  type ModelCapabilities,
} from '../provider/capabilities';
import type { DiscoveredModel, ProviderId, ServerEndpoint } from '../provider/types';
import type { Logger } from '../utils/logger';
import type { ActiveModelSelection, ModelRegistry } from './modelRegistry';
import type { ServerDiscoveryService } from './serverDiscovery';

function key(providerId: string, modelId: string): string {
  return `${providerId}:${modelId}`;
}

/**
 * Knows what each discovered model can do (chat, tools, vision, thinking) and how large a context
 * it really has. Data comes from the servers' native APIs, refreshed after every discovery and
 * after requests (Ollama only allocates a context window once a model is loaded), and is corrected
 * by what errors reveal at runtime.
 */
export class ModelInfoService implements vscode.Disposable {
  private readonly capabilities = new Map<string, ModelCapabilities>();
  /** Facts learned from server errors this session; they override fetched data. */
  private readonly learned = new Map<string, Partial<ModelCapabilities>>();
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChange = this.onDidChangeEmitter.event;
  private readonly subscriptions: vscode.Disposable[] = [];
  private refreshing: Promise<void> | undefined;

  constructor(
    private readonly discovery: ServerDiscoveryService,
    private readonly registry: ModelRegistry,
    private readonly logger: Logger
  ) {
    this.subscriptions.push(discovery.onDidChange(() => void this.refreshAll()));
  }

  // Queries ------------------------------------------------------------------------------------

  /** Capabilities for a model; falls back to name heuristics before data has been fetched. */
  public getCapabilities(providerId: string, modelId: string): ModelCapabilities {
    const base = this.capabilities.get(key(providerId, modelId)) ?? guessCapabilitiesFromName(modelId);
    const learned = this.learned.get(key(providerId, modelId));
    return learned ? { ...base, ...learned } : base;
  }

  /** Context window to budget against, or undefined when unknown or detection is disabled. */
  public getDetectedContextLength(providerId: string, modelId: string): number | undefined {
    if (!getSettings().autoDetectContextLength) {
      return undefined;
    }
    return effectiveContextLength(this.capabilities.get(key(providerId, modelId)));
  }

  /** All discovered models that can chat (embedding models removed), with capabilities. */
  public chatModels(): Array<DiscoveredModel & { caps: ModelCapabilities }> {
    return this.discovery
      .getAllModels()
      .map((m) => ({ ...m, caps: this.getCapabilities(m.providerId, m.id) }))
      .filter((m) => m.caps.chat);
  }

  /** Best models to switch to for Agent mode, best first. */
  public toolModelSuggestions(excludeKey?: string): Array<DiscoveredModel & { caps: ModelCapabilities }> {
    return rankToolModels(this.chatModels()).filter((m) => key(m.providerId, m.id) !== excludeKey);
  }

  /** Number of discovered embedding-only models (hidden from chat pickers). */
  public hiddenEmbeddingCount(): number {
    return this.discovery.getAllModels().filter((m) => !this.getCapabilities(m.providerId, m.id).chat).length;
  }

  // Updates ------------------------------------------------------------------------------------

  /** Ensures the active model's data is present (used before building prompts). */
  public async ensureDetected(model: ActiveModelSelection): Promise<number | undefined> {
    const known = this.capabilities.get(key(model.providerId, model.modelId));
    // Ollama only allocates a context window when it loads a model, so re-check unloaded models
    // (cheap: /api/show results are cached by digest).
    if (!known || (model.providerId === 'ollama' && !known.loaded)) {
      const endpoint = this.registry.resolveActiveEndpoint();
      if (endpoint && endpoint.id === model.providerId) {
        await this.refreshEndpoint(endpoint, [model.modelId]);
      }
    }
    return this.getDetectedContextLength(model.providerId, model.modelId);
  }

  /** Re-reads one server (e.g. after a request, when a model may have been loaded). */
  public async refreshEndpoint(endpoint: ServerEndpoint, modelIds?: readonly string[]): Promise<void> {
    const ids =
      modelIds ?? this.discovery.getAllModels().filter((m) => m.providerId === endpoint.id).map((m) => m.id);
    const fetched = await fetchServerCapabilities(endpoint, ids);
    let changed = false;
    for (const [id, caps] of fetched) {
      const k = key(endpoint.id, id);
      const before = this.capabilities.get(k);
      if (!before || JSON.stringify(before) !== JSON.stringify(caps)) {
        changed = true;
      }
      this.capabilities.set(k, caps);
    }
    if (changed) {
      this.onDidChangeEmitter.fire();
    }
  }

  /** Records a fact revealed by a server error, e.g. "does not support tools". */
  public learn(providerId: ProviderId, modelId: string, facts: Partial<ModelCapabilities>): void {
    const k = key(providerId, modelId);
    this.learned.set(k, { ...this.learned.get(k), ...facts });
    this.logger.info(`Learned about ${k}: ${JSON.stringify(facts)}`);
    this.onDidChangeEmitter.fire();
  }

  public clear(): void {
    this.capabilities.clear();
    this.learned.clear();
  }

  public dispose(): void {
    this.subscriptions.forEach((s) => s.dispose());
    this.onDidChangeEmitter.dispose();
  }

  private refreshAll(): Promise<void> {
    if (this.refreshing) {
      return this.refreshing;
    }
    this.refreshing = (async () => {
      const online = this.discovery.getStatuses().filter((s) => s.state === 'online');
      await Promise.all(
        online.map((s) =>
          this.refreshEndpoint(
            s.endpoint,
            s.models.map((m) => m.id)
          ).catch((err) => this.logger.debug(`Capability check failed for ${s.endpoint.label}: ${String(err)}`))
        )
      );
    })().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }
}

export type { ModelCapabilities };
