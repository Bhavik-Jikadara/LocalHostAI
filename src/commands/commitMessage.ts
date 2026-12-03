import * as vscode from 'vscode';
import { charsForTokens, estimateTokens } from '../context/tokenBudget';
import { buildCommitMessagePrompt } from '../prompts/prompts';
import { LocalHostAiError } from '../provider/errors';
import {
  getChangesForCommit,
  getGitApi,
  getRecentSubjects,
  pickRepository,
  type GitRepository,
} from '../services/git';
import {
  generate,
  resolveActiveModel,
  withCancellableProgress,
  type ExtensionServices,
  type ResolvedModel,
} from '../services/llmSession';
import { handleExtensionError } from '../ui/errorHandler';
import type { Logger } from '../utils/logger';
import { cleanCommitMessage, trimDiffForPrompt } from '../utils/text';

/**
 * Generates a commit message for a repository's staged (or, if none, unstaged) changes.
 * Returns undefined when there is nothing to commit.
 */
export async function generateCommitMessage(
  repo: GitRepository,
  resolved: ResolvedModel,
  logger: Logger,
  options: { signal?: AbortSignal; onToken?: (token: string) => void }
): Promise<{ message: string; staged: boolean } | undefined> {
  const { diff, staged } = await getChangesForCommit(repo);
  if (!diff.trim()) {
    return undefined;
  }

  const subjects = await getRecentSubjects(repo);
  const system = resolved.params.systemPrompt;
  const overheadTokens = estimateTokens(system) + estimateTokens(buildCommitMessagePrompt('', subjects)) + 64;
  const diffTokenBudget = Math.max(
    256,
    resolved.params.contextLength - Math.min(resolved.params.maxResponseTokens, 512) - overheadTokens
  );
  const trimmedDiff = trimDiffForPrompt(diff, charsForTokens(diff, diffTokenBudget));

  const raw = await generate(resolved, logger, {
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: buildCommitMessagePrompt(trimmedDiff, subjects) },
    ],
    maxTokens: Math.min(resolved.params.maxResponseTokens, 512),
    temperature: Math.min(resolved.params.temperature, 0.3),
    signal: options.signal,
    onToken: options.onToken,
  });

  const message = cleanCommitMessage(raw);
  if (!message) {
    throw new LocalHostAiError('HTTP_ERROR', 'The local model returned an empty commit message.');
  }
  return { message, staged };
}

/**
 * Command: fills the Source Control commit input box with a generated message, streaming it in.
 */
export async function runGenerateCommitMessage(
  services: ExtensionServices,
  scmArg?: { rootUri?: vscode.Uri }
): Promise<void> {
  const api = await getGitApi();
  if (!api) {
    vscode.window.showWarningMessage(vscode.l10n.t('LocalHost AI: The built-in Git extension is not available.'));
    return;
  }
  const repo = await pickRepository(api, scmArg);
  if (!repo) {
    vscode.window.showInformationMessage(vscode.l10n.t('LocalHost AI: No Git repository found.'));
    return;
  }

  const resolved = await resolveActiveModel(services, { interactive: true });
  if (!resolved) {
    return;
  }

  const previous = repo.inputBox.value;
  try {
    const result = await withCancellableProgress(
      `LocalHost AI: Writing commit message (${resolved.model.modelId})...`,
      async (signal) => {
        let streamed = '';
        return generateCommitMessage(repo, resolved, services.logger, {
          signal,
          onToken: (token) => {
            streamed += token;
            repo.inputBox.value = streamed.trimStart();
          },
        });
      },
      vscode.ProgressLocation.SourceControl
    );

    if (!result) {
      repo.inputBox.value = previous;
      vscode.window.showInformationMessage(vscode.l10n.t('LocalHost AI: There are no changes to describe.'));
      return;
    }
    repo.inputBox.value = result.message;
    if (!result.staged) {
      vscode.window.setStatusBarMessage(vscode.l10n.t('LocalHost AI: Nothing staged — message describes all changes.'), 5000);
    }
  } catch (err) {
    repo.inputBox.value = previous;
    await handleExtensionError(err, services.logger);
  }
}
