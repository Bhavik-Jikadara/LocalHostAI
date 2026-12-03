import { LocalHostAiError } from '../provider/errors';
import type { ChatMode, ModelNotice, UiError, UiErrorAction, UiModelCaps } from './protocol';

/**
 * Turns failures into error cards with a clear title, the server's own detail, and buttons that
 * fix the problem (switch model, switch mode, retry, ...). Must not import `vscode` (unit tested).
 */

export interface ModelSuggestion {
  key: string;
  label: string;
}

export interface ErrorContext {
  mode: ChatMode;
  modelLabel?: string;
  /** Tool-capable models to offer when the current one cannot run Agent mode, best first. */
  toolModels: readonly ModelSuggestion[];
  /** Other chat models to offer when the current one cannot chat or does not fit. */
  chatModels: readonly ModelSuggestion[];
  /** Models that accept images, best first. */
  visionModels?: readonly ModelSuggestion[];
}

const RETRY: UiErrorAction = { label: 'Retry', kind: 'retry' };
const SHOW_LOG: UiErrorAction = { label: 'Show log', kind: 'showLog' };
const SELECT_MODEL: UiErrorAction = { label: 'Choose model…', kind: 'selectModel' };

function switchActions(models: readonly ModelSuggestion[], max = 2): UiErrorAction[] {
  return models.slice(0, max).map((m, i) => ({
    label: `Use ${m.label}`,
    kind: 'switchModelRetry' as const,
    modelKey: m.key,
    primary: i === 0,
  }));
}

/** The error a server sends back when Agent mode targets a model without tool calling. */
export function toolsUnsupportedError(ctx: ErrorContext, detail?: string): UiError {
  const name = ctx.modelLabel ?? 'This model';
  const suggestions = switchActions(ctx.toolModels);
  return {
    code: 'TOOLS_UNSUPPORTED',
    title: `${name} can't use tools`,
    detail:
      detail ??
      `Agent mode reads files, edits code, and runs commands through tool calling, which ${name} does not support.`,
    hint:
      suggestions.length > 0
        ? 'Switch to a model with tool support, or ask the same question in Ask mode.'
        : 'No tool-capable model is installed. Try `ollama pull qwen2.5-coder:7b` or `ollama pull qwen3:8b`, or use Ask mode.',
    actions: [...suggestions, { label: 'Use Ask mode', kind: 'askMode', primary: suggestions.length === 0 }, SELECT_MODEL],
  };
}

/** The current model cannot see the attached images. */
export function visionUnsupportedError(ctx: ErrorContext, detail?: string): UiError {
  const name = ctx.modelLabel ?? 'This model';
  const suggestions = switchActions(ctx.visionModels ?? []);
  return {
    code: 'VISION_UNSUPPORTED',
    title: `${name} can't see images`,
    detail: detail ?? `The message has images, but ${name} is a text-only model.`,
    hint:
      suggestions.length > 0
        ? 'Switch to a vision model, or remove the images and send again.'
        : 'No vision model is installed. Try `ollama pull gemma3:4b` or `ollama pull qwen2.5vl:7b`, or remove the images.',
    actions: [...suggestions, SELECT_MODEL],
  };
}

export function notAChatModelError(ctx: ErrorContext, detail?: string): UiError {
  const name = ctx.modelLabel ?? 'This model';
  return {
    code: 'NOT_A_CHAT_MODEL',
    title: `${name} is not a chat model`,
    detail: detail ?? `${name} is an embedding model. It turns text into vectors and cannot write replies.`,
    actions: [...switchActions(ctx.chatModels), SELECT_MODEL],
  };
}

/** Builds an error card for any failure from a chat request. */
export function presentError(err: unknown, ctx: ErrorContext): UiError {
  const message = err instanceof Error ? err.message : String(err);
  const code = err instanceof LocalHostAiError ? err.code : 'UNKNOWN';

  switch (code) {
    case 'TOOLS_UNSUPPORTED':
      return toolsUnsupportedError(ctx, message);
    case 'NOT_A_CHAT_MODEL':
      return notAChatModelError(ctx, message);
    case 'SERVER_OFFLINE':
      return {
        code,
        title: 'Server not reachable',
        detail: message,
        hint: 'Start Ollama (`ollama serve`) or LM Studio’s local server, then retry.',
        actions: [{ ...RETRY, primary: true }, { label: 'Check servers', kind: 'checkServers' }, { label: 'Server settings', kind: 'openSettings', query: 'localhostAI url' }],
      };
    case 'MODEL_NOT_LOADED':
    case 'NO_MODELS_FOUND':
      return {
        code,
        title: 'Model not available',
        detail: message,
        hint: 'Pull or load the model on the server, or pick a different one.',
        actions: [...switchActions(ctx.chatModels, 1), SELECT_MODEL, { label: 'Check servers', kind: 'checkServers' }],
      };
    case 'TIMEOUT':
      return {
        code,
        title: 'The model took too long',
        detail: message,
        hint: 'Large models can be slow to load the first time. Retry, or raise localhostAI.requestTimeoutMs.',
        actions: [{ ...RETRY, primary: true }, { label: 'Timeout setting', kind: 'openSettings', query: 'localhostAI.requestTimeoutMs' }],
      };
    case 'CONTEXT_OVERFLOW':
      return {
        code,
        title: 'Conversation too long for this model',
        detail: message,
        hint: 'Start a new chat, attach less context, or lower localhostAI.contextLength to match the server.',
        actions: [{ label: 'New chat', kind: 'newChat', primary: true }, { label: 'Context setting', kind: 'openSettings', query: 'localhostAI.contextLength' }, RETRY],
      };
    case 'OUT_OF_MEMORY':
      return {
        code,
        title: 'Not enough memory to load the model',
        detail: message,
        hint: 'Close other models or apps, or pick a smaller model / lower quantization.',
        actions: [...switchActions(ctx.chatModels, 1), SELECT_MODEL, RETRY],
      };
    case 'TRUNCATED':
      return {
        code,
        title: 'The reply was cut off',
        detail: message,
        hint: 'Raise localhostAI.maxResponseTokens, or ask for a smaller change.',
        actions: [{ label: 'Response limit', kind: 'openSettings', query: 'localhostAI.maxResponseTokens', primary: true }, RETRY],
      };
    case 'NO_WORKSPACE':
      return { code, title: 'Open a folder first', detail: message, actions: [{ label: 'Use Ask mode', kind: 'askMode', primary: true }] };
    case 'INVALID_URL':
      return {
        code,
        title: 'Invalid server URL',
        detail: message,
        actions: [{ label: 'Server settings', kind: 'openSettings', query: 'localhostAI url', primary: true }],
      };
    default:
      return {
        code,
        title: 'Request failed',
        detail: message,
        actions: [{ ...RETRY, primary: true }, SHOW_LOG],
      };
  }
}

/** Error card when no model is selected or reachable at all. */
export function noModelError(): UiError {
  return {
    code: 'NO_MODEL',
    title: 'No local model available',
    detail: 'LocalHost AI could not find a running Ollama, LM Studio, or custom server with a chat model.',
    hint: 'Start a server (for example `ollama serve`) and pull a model (`ollama pull qwen2.5-coder:7b`).',
    actions: [{ label: 'Check again', kind: 'checkServers', primary: true }, { label: 'Server settings', kind: 'openSettings', query: 'localhostAI url' }],
  };
}

/** Wraps errors saved by v0.3 (plain strings) so the webview renders a single card shape. */
export function normalizeStoredError(error: UiError | string | undefined): UiError | undefined {
  if (error === undefined || typeof error !== 'string') {
    return error;
  }
  return { code: 'LEGACY', title: 'Request failed', detail: error, actions: [RETRY] };
}

/**
 * A notice above the composer when the active model can't do what the current mode needs, so the
 * user finds out before sending rather than from a server error.
 */
export function modelNoticeFor(
  mode: ChatMode,
  modelLabel: string | undefined,
  caps: UiModelCaps & { chat: boolean } | undefined,
  ctx: Pick<ErrorContext, 'toolModels' | 'chatModels' | 'visionModels'>,
  imageCount = 0
): ModelNotice | undefined {
  if (!modelLabel || !caps) {
    return undefined;
  }
  if (imageCount > 0 && caps.chat && !caps.vision) {
    const best = ctx.visionModels?.[0];
    return {
      severity: 'warning',
      text: `${modelLabel} can't see images. Switch to a vision model, or remove the image${imageCount === 1 ? '' : 's'}.`,
      actions: [
        ...(best ? [{ label: `Use ${best.label}`, kind: 'switchModelRetry' as const, modelKey: best.key, primary: true }] : []),
        SELECT_MODEL,
      ],
    };
  }
  if (!caps.chat) {
    return {
      severity: 'warning',
      text: `${modelLabel} is an embedding model and can't chat.`,
      actions: [...switchActions(ctx.chatModels, 1), SELECT_MODEL],
    };
  }
  if (mode === 'agent' && caps.tools === 'none') {
    const best = ctx.toolModels[0];
    return {
      severity: 'warning',
      text: `${modelLabel} doesn't support tools, so Agent mode can't run.`,
      actions: [
        ...(best ? [{ label: `Use ${best.label}`, kind: 'switchModelRetry' as const, modelKey: best.key, primary: true }] : []),
        { label: 'Use Ask mode', kind: 'askMode', primary: !best },
        SELECT_MODEL,
      ],
    };
  }
  if (mode === 'agent' && caps.tools === 'text') {
    return {
      severity: 'info',
      text: `${modelLabel} has no native tool calling; LocalHost AI will read tool calls from its text. Results may vary.`,
      actions: [],
    };
  }
  return undefined;
}
