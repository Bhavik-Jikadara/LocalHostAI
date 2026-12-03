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
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private pollAttempt = 0;
  private disposed = false;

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
    this.disposed = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
    }
    this.onDidChangeEmitter.dispose();
  }

  /**
   * While no configured server is online, checks again with backoff (15s, 30s, 60s, then every
   * 2 minutes), so a server started after VS Code is found without a manual refresh.
   */
  private schedulePoll(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
    const anyOnline = this.statuses.some((s) => s.state === 'online');
    const anyConfigured = this.statuses.some((s) => s.state !== 'unconfigured');
    if (this.disposed || anyOnline || !anyConfigured) {
      this.pollAttempt = 0;
      return;
    }
    const delay = offlinePollDelayMs(this.pollAttempt++);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      if (!vscode.window.state.focused) {
        // Don't probe while the window is in the background; try again later.
        this.pollAttempt = Math.max(0, this.pollAttempt - 1);
        this.schedulePoll();
        return;
      }
      void this.refreshServers();
    }, delay);
  }

  private async runRefresh(): Promise<readonly ServerStatus[]> {
    const settings = getSettings();
    const endpoints = getConfiguredEndpoints(settings);

    const results = await Promise.all(
      endpoints.map((endpoint) => this.probeEndpoint(endpoint, settings.discoveryTimeoutMs))
    );

    const wasOnline = this.statuses.some((s) => s.state === 'online');
    this.statuses = results;
    if (!wasOnline && results.some((s) => s.state === 'online') && this.pollAttempt > 0) {
      this.logger.info('A local model server came online.');
    }
    this.schedulePoll();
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

/** Delay before the next check while every server is offline. */
export function offlinePollDelayMs(attempt: number): number {
  return Math.min(120_000, 15_000 * 2 ** Math.max(0, attempt));
}
