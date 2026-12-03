import * as vscode from 'vscode';
import { getConfiguredEndpoints, getSettings, resolveModelParameters } from '../config/settings';
import { OpenAiCompatibleClient } from '../provider/openAiCompatibleClient';
import type { DiscoveredModel } from '../provider/types';
import type { ModelInfoService, ModelCapabilities } from '../services/modelInfoService';
import type { ModelRegistry } from '../services/modelRegistry';
import type { Logger } from '../utils/logger';
import { isSensitiveFileName } from '../utils/sensitive';
import {
  bestSnippets,
  cleanInlineCompletion,
  formatCrossFileContext,
  lineComment,
  pickFimModel,
  sameLanguageFamily,
  type SourceFile,
} from './fimContext';

const MAX_PREFIX_CHARS = 2400;
const MAX_SUFFIX_CHARS = 800;
const MAX_CONTEXT_CHARS = 1800;
const MAX_RECENT = 20;
const MAX_FILE_CHARS = 200_000;

export type FimModel = DiscoveredModel & { caps: ModelCapabilities };

/**
 * Provides debounced, cancellable Fill-In-The-Middle (FIM) inline completions.
 * Disabled by default behind `localhostAI.inlineCompletions.enabled`.
 *
 * Uses its own model (`inlineCompletions.model`, or the best small FIM-capable model installed)
 * so a large chat model never slows typing, and adds related code from recently used files.
 */
export class LocalHostInlineCompletionProvider
  implements vscode.InlineCompletionItemProvider, vscode.Disposable
{
  private activeAbortController: AbortController | undefined;
  /** Recently focused or edited documents, most recent first (URI strings). */
  private recent: string[] = [];
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly onDidChangeModelEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeModel = this.onDidChangeModelEmitter.event;
  private lastModelKey: string | undefined;

  constructor(
    private readonly registry: ModelRegistry,
    private readonly modelInfo: ModelInfoService,
    private readonly logger: Logger
  ) {
    const touch = (doc: vscode.TextDocument | undefined): void => {
      if (!doc || doc.uri.scheme !== 'file') {
        return;
      }
      const key = doc.uri.toString();
      if (this.recent[0] !== key) {
        this.recent = [key, ...this.recent.filter((k) => k !== key)].slice(0, MAX_RECENT);
      }
    };
    this.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor((e) => touch(e?.document)),
      vscode.workspace.onDidChangeTextDocument((e) => touch(e.document)),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        this.recent = this.recent.filter((k) => k !== doc.uri.toString());
      }),
      registry.onDidChangeActiveModel(() => this.fireIfModelChanged()),
      modelInfo.onDidChange(() => this.fireIfModelChanged()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('localhostAI.inlineCompletions.model')) {
          this.fireIfModelChanged();
        }
      }),
      this.onDidChangeModelEmitter
    );
    touch(vscode.window.activeTextEditor?.document);
  }

  /** The model inline completions use right now, or undefined when none can do FIM. */
  public completionModel(): FimModel | undefined {
    const active = this.registry.getActiveModel();
    return pickFimModel(
      this.modelInfo.chatModels(),
      getSettings().inlineCompletions.model,
      active ? { providerId: active.providerId, id: active.modelId } : undefined
    );
  }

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

    const model = this.completionModel();
    const endpoint = model && getConfiguredEndpoints(settings).find((ep) => ep.id === model.providerId);
    if (!model || !endpoint) {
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

      const context = settings.inlineCompletions.crossFileContext ? this.crossFileContext(document, prefix) : '';
      const modelParams = resolveModelParameters(model.providerId, model.id, settings);
      const client = new OpenAiCompatibleClient(endpoint, this.logger);

      const completion = await client.completeFim({
        model: model.id,
        prompt: context + prefix,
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

      const item = new vscode.InlineCompletionItem(cleaned, new vscode.Range(position, position));
      // Runs when the user accepts the suggestion (local usage statistics only).
      item.command = { title: 'Accepted', command: 'localhostAI.usage.inlineAccepted', arguments: [cleaned.length] };
      return new vscode.InlineCompletionList([item]);
    } catch (err) {
      // Inline completions must fail silently in the editor UI and log diagnostics only.
      this.logger.debug(
        `Inline completion skipped (${model.id}): ${err instanceof Error ? err.message : String(err)}`
      );
      return undefined;
    } finally {
      cancelSub.dispose();
      if (this.activeAbortController === controller) {
        this.activeAbortController = undefined;
      }
    }
  }

  /** Related code from recently used files of the same language, as a comment block. */
  private crossFileContext(document: vscode.TextDocument, prefix: string): string {
    if (!lineComment(document.languageId)) {
      return '';
    }
    const open = new Map(vscode.workspace.textDocuments.map((d) => [d.uri.toString(), d]));
    const files: SourceFile[] = [];
    for (const key of this.recent) {
      const doc = open.get(key);
      if (
        !doc ||
        doc === document ||
        doc.uri.scheme !== 'file' ||
        !sameLanguageFamily(doc.languageId, document.languageId) ||
        isSensitiveFileName(doc.fileName) ||
        !vscode.workspace.getWorkspaceFolder(doc.uri)
      ) {
        continue;
      }
      const text = doc.getText();
      if (text.length > MAX_FILE_CHARS) {
        continue;
      }
      files.push({ path: vscode.workspace.asRelativePath(doc.uri, false), text });
      if (files.length >= 8) {
        break;
      }
    }
    if (files.length === 0) {
      return '';
    }
    const query = prefix.split('\n').slice(-30).join('\n');
    return formatCrossFileContext(bestSnippets(query, files, { maxChars: MAX_CONTEXT_CHARS }), document.languageId);
  }

  private fireIfModelChanged(): void {
    const model = this.completionModel();
    const key = model ? `${model.providerId}:${model.id}` : undefined;
    if (key !== this.lastModelKey) {
      this.lastModelKey = key;
      this.onDidChangeModelEmitter.fire();
    }
  }

  public dispose(): void {
    this.activeAbortController?.abort();
    this.subscriptions.forEach((s) => s.dispose());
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
