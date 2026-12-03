import * as vscode from 'vscode';
import { getSettings, resolveModelParameters } from '../config/settings';
import { OpenAiCompatibleClient } from '../provider/openAiCompatibleClient';
import type { ModelRegistry } from '../services/modelRegistry';
import type { Logger } from '../utils/logger';
import { isSensitiveFileName } from '../utils/sensitive';

const MAX_PREFIX_CHARS = 2400;
const MAX_SUFFIX_CHARS = 800;

/**
 * Provides debounced, cancellable Fill-In-The-Middle (FIM) inline completions.
 * Disabled by default behind `localhostAI.inlineCompletions.enabled`.
 */
export class LocalHostInlineCompletionProvider
  implements vscode.InlineCompletionItemProvider, vscode.Disposable
{
  private activeAbortController: AbortController | undefined;

  constructor(
    private readonly registry: ModelRegistry,
    private readonly logger: Logger
  ) {}

  public async provideInlineCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    _context: vscode.InlineCompletionContext,
    token: vscode.CancellationToken
  ): Promise<vscode.InlineCompletionList | undefined> {
    const settings = getSettings();
    if (!settings.inlineCompletions.enabled || token.isCancellationRequested) {
      return undefined;
    }
    // Never send secrets (.env, keys, credentials) to the model.
    if (isSensitiveFileName(document.fileName)) {
      return undefined;
    }

    const active = this.registry.getActiveModel();
    const endpoint = this.registry.resolveActiveEndpoint();
    if (!active || !endpoint) {
      return undefined;
    }

    // Abort any superseded in-flight request before waiting on the debounce timer.
    this.activeAbortController?.abort();

    const proceeded = await waitWithCancellation(settings.inlineCompletions.debounceMs, token);
    if (!proceeded || token.isCancellationRequested) {
      return undefined;
    }

    const controller = new AbortController();
    this.activeAbortController = controller;
    const cancelSub = token.onCancellationRequested(() => controller.abort());

    try {
      const { prefix, suffix } = extractPrefixAndSuffix(document, position);
      if (!prefix.trim() && !suffix.trim()) {
        return undefined;
      }

      const modelParams = resolveModelParameters(active.providerId, active.modelId, settings);
      const client = new OpenAiCompatibleClient(endpoint, this.logger);

      const completion = await client.completeFim({
        model: active.modelId,
        prompt: prefix,
        suffix,
        temperature: Math.min(modelParams.temperature, 0.2),
        maxTokens: settings.inlineCompletions.maxTokens,
        stop: ['\n\n\n', '```'],
        signal: controller.signal,
        timeoutMs: Math.min(settings.requestTimeoutMs, 15000),
      });

      if (token.isCancellationRequested) {
        return undefined;
      }

      const cleaned = cleanInlineCompletion(completion);
      if (!cleaned) {
        return undefined;
      }

      return new vscode.InlineCompletionList([
        new vscode.InlineCompletionItem(cleaned, new vscode.Range(position, position)),
      ]);
    } catch (err) {
      // Inline completions must fail silently in the editor UI and log diagnostics only.
      this.logger.debug(
        `Inline completion skipped: ${err instanceof Error ? err.message : String(err)}`
      );
      return undefined;
    } finally {
      cancelSub.dispose();
      if (this.activeAbortController === controller) {
        this.activeAbortController = undefined;
      }
    }
  }

  public dispose(): void {
    this.activeAbortController?.abort();
  }
}

function extractPrefixAndSuffix(
  document: vscode.TextDocument,
  position: vscode.Position
): { prefix: string; suffix: string } {
  const startOffset = document.offsetAt(position);
  const fullText = document.getText();

  const prefixStart = Math.max(0, startOffset - MAX_PREFIX_CHARS);
  const suffixEnd = Math.min(fullText.length, startOffset + MAX_SUFFIX_CHARS);

  return {
    prefix: fullText.slice(prefixStart, startOffset),
    suffix: fullText.slice(startOffset, suffixEnd),
  };
}

function cleanInlineCompletion(raw: string): string {
  const withoutFences = raw.replace(/^```[\w-]*\r?\n?/, '').replace(/\r?\n?```$/, '');
  return withoutFences.trimEnd() ? withoutFences : '';
}

function waitWithCancellation(ms: number, token: vscode.CancellationToken): Promise<boolean> {
  return new Promise((resolve) => {
    if (token.isCancellationRequested) {
      resolve(false);
      return;
    }

    const timer = setTimeout(() => {
      sub.dispose();
      resolve(true);
    }, ms);

    const sub = token.onCancellationRequested(() => {
      clearTimeout(timer);
      sub.dispose();
      resolve(false);
    });
  });
}
