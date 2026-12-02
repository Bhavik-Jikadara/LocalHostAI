import * as path from 'path';

/**
 * File names never read into model context automatically: env files, keys, certificates.
 * This module must not import `vscode` so it can be unit tested in plain Node.
 */
const SENSITIVE_FILENAME_PATTERNS = [/^\.env(\.|$)/i, /\.pem$/i, /\.key$/i, /id_rsa/i, /id_ed25519/i, /\.p12$/i, /\.pfx$/i];

export function isSensitiveFileName(fileName: string): boolean {
  const baseName = path.basename(fileName);
  return SENSITIVE_FILENAME_PATTERNS.some((pattern) => pattern.test(baseName));
}
