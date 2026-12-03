import * as path from 'path';

/**
 * File names never read into model context automatically: env files, keys, certificates,
 * credential stores and cloud / package-manager configs that hold tokens.
 * This module must not import `vscode` so it can be unit tested in plain Node.
 */
const SENSITIVE_FILENAME_PATTERNS = [
  /^\.env(\.|$)/i,
  /\.pem$/i,
  /\.key$/i,
  /id_rsa/i,
  /id_ed25519/i,
  /id_ecdsa/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /\.keystore$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.netrc$/i,
  /^_netrc$/i,
  /^\.git-credentials$/i,
  /^\.htpasswd$/i,
  /^credentials(\.json)?$/i,
  /^client_secret.*\.json$/i,
  /^service[-_]?account.*\.json$/i,
  /\.tfvars(\.json)?$/i,
  /^terraform\.tfstate(\.backup)?$/i,
  /^kubeconfig$/i,
  /^secrets?\.(json|ya?ml|toml)$/i,
];

/** Folders whose files are all sensitive (cloud CLIs, SSH, GPG, Docker, Kubernetes). */
const SENSITIVE_DIRS = new Set(['.aws', '.ssh', '.gnupg', '.kube', '.docker', '.azure', 'gcloud']);

export function isSensitiveFileName(fileName: string): boolean {
  const baseName = path.basename(fileName);
  if (SENSITIVE_FILENAME_PATTERNS.some((pattern) => pattern.test(baseName))) {
    return true;
  }
  return fileName
    .split(/[\\/]/)
    .slice(0, -1)
    .some((part) => SENSITIVE_DIRS.has(part.toLowerCase()));
}
