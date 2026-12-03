/**
 * Images for vision models, and the chat header's context meter.
 * Must not import `vscode` (unit tested).
 */

import { estimateTokens } from './tokenBudget';

export const IMAGE_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

/** Largest image sent to a model, in bytes (servers reject or choke on larger ones). */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/** Most images attached to one message. */
export const MAX_IMAGES_PER_MESSAGE = 6;
/** Rough prompt cost of one image; vision encoders use a few hundred to ~1500 tokens. */
export const IMAGE_TOKEN_ESTIMATE = 768;

/** The image MIME type for a file path, or undefined when it is not a supported image. */
export function imageMimeForPath(path: string): string | undefined {
  const ext = path.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  return ext ? IMAGE_MIME_BY_EXTENSION[ext] : undefined;
}

/**
 * Checks a `data:image/...;base64,` URL from the webview: a supported type, valid base64, and
 * not too large. Returns the MIME type and decoded size, or an error message.
 */
export function validateImageDataUrl(url: string): { mime: string; bytes: number } | { error: string } {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(url);
  if (!match) {
    return { error: 'Not a base64 image.' };
  }
  const mime = match[1].toLowerCase();
  if (!Object.values(IMAGE_MIME_BY_EXTENSION).includes(mime)) {
    return { error: `Unsupported image type ${mime}. Use PNG, JPEG, GIF or WebP.` };
  }
  const b64 = match[2];
  const bytes = Math.floor((b64.length * 3) / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
  if (bytes > MAX_IMAGE_BYTES) {
    return { error: `The image is ${(bytes / 1048576).toFixed(1)} MB; the limit is ${MAX_IMAGE_BYTES / 1048576} MB.` };
  }
  return { mime, bytes };
}

export function toImageDataUrl(mime: string, data: Uint8Array): string {
  return `data:${mime};base64,${Buffer.from(data).toString('base64')}`;
}

export interface MeterMessage {
  role: 'user' | 'assistant';
  /** Visible text of the message. */
  text: string;
  imageCount?: number;
  pending?: boolean;
  /** Tokens the server reported for the request that produced this (assistant) message. */
  usage?: { promptTokens: number; completionTokens: number };
}

export interface ContextMeter {
  used: number;
  limit: number;
  /** True when `used` is an estimate rather than the server's own count. */
  estimated: boolean;
}

/**
 * How full the model's context is for the next request. Uses the server's count from the last
 * finished reply when there is one (plus anything after it), otherwise an estimate.
 * Returns undefined for an empty conversation or an unknown limit.
 */
export function contextMeter(
  messages: readonly MeterMessage[],
  systemPromptTokens: number,
  limit: number | undefined
): ContextMeter | undefined {
  if (!limit || limit <= 0 || messages.length === 0) {
    return undefined;
  }
  const cost = (m: MeterMessage): number => estimateTokens(m.text) + (m.imageCount ?? 0) * IMAGE_TOKEN_ESTIMATE;
  let anchor = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'assistant' && m.usage && !m.pending) {
      anchor = i;
      break;
    }
  }
  if (anchor >= 0) {
    const { promptTokens, completionTokens } = messages[anchor].usage!;
    const after = messages.slice(anchor + 1).reduce((n, m) => n + cost(m), 0);
    return { used: promptTokens + completionTokens + after, limit, estimated: after > 0 };
  }
  const used = systemPromptTokens + messages.reduce((n, m) => n + cost(m), 0);
  return { used, limit, estimated: true };
}
