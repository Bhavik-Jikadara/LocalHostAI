import * as vscode from 'vscode';
import { getConfiguredEndpoints, getSettings } from '../config/settings';
import { OpenAiCompatibleClient } from '../provider/openAiCompatibleClient';
import type { DiscoveredModel, ProviderId, ServerEndpoint, ServerStatus } from '../provider/types';
import type { Logger } from '../utils/logger';

/**
 * Probes configured local LLM servers (Ollama, LM Studio, and optional custom endpoint)
 * in parallel without blocking VS Code startup.
 */
export class ServerDiscoveryService implements vscode.Disposable {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<readonly ServerStatus[]>();
  public readonly onDidChange = this.onDidChangeEmitter.event;

  private statuses: ServerStatus[] = [];
  private activeRefresh: Promise<readonly ServerStatus[]> | undefined;

  constructor(private readonly logger: Logger) {}

  public getStatuses(): readonly ServerStatus[] {
    return this.statuses;
  }

  public getAllModels(): DiscoveredModel[] {
    return this.statuses.flatMap((status) => status.models);
  }

  public getEndpoint(providerId: ProviderId): ServerEndpoint | undefined {
    return this.statuses.find((s) => s.endpoint.id === providerId)?.endpoint;
  }

  public async refreshServers(): Promise<readonly ServerStatus[]> {
    if (this.activeRefresh) {
      return this.activeRefresh;
    }

    this.activeRefresh = this.runRefresh().finally(() => {
      this.activeRefresh = undefined;
    });
    return this.activeRefresh;
  }

  public dispose(): void {
    this.onDidChangeEmitter.dispose();
  }

  private async runRefresh(): Promise<readonly ServerStatus[]> {
    const settings = getSettings();
    const endpoints = getConfiguredEndpoints(settings);

    const results = await Promise.all(
      endpoints.map((endpoint) => this.probeEndpoint(endpoint, settings.discoveryTimeoutMs))
    );

    this.statuses = results;
    this.onDidChangeEmitter.fire(this.statuses);
    return this.statuses;
  }

  private async probeEndpoint(
    endpoint: ServerEndpoint,
    timeoutMs: number
  ): Promise<ServerStatus> {
    const startedAt = Date.now();
    const client = new OpenAiCompatibleClient(endpoint, this.logger);

    try {
      const models = await client.listModels({ timeoutMs });
      const latencyMs = Date.now() - startedAt;
      this.logger.info(
        `Detected ${endpoint.label} at ${endpoint.baseUrl} (${models.length} model(s), ${latencyMs}ms)`
      );
      return {
        endpoint,
        state: 'online',
        models,
        latencyMs,
        checkedAt: Date.now(),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.debug(`${endpoint.label} offline/unreachable at ${endpoint.baseUrl}: ${message}`);
      return {
        endpoint,
        state: 'offline',
        models: [],
        errorMessage: message,
        checkedAt: Date.now(),
      };
    }
  }
}
