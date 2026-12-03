import * as vscode from 'vscode';
import { LocalHostAiError } from '../provider/errors';
import type { Logger } from '../utils/logger';

/**
 * Logs errors to the "LocalHost AI" OutputChannel and presents actionable notifications
 * for offline servers, missing/unloaded models, and timeouts.
 */
export async function handleExtensionError(err: unknown, logger: Logger): Promise<void> {
  if (err instanceof LocalHostAiError && err.code === 'ABORTED') {
    logger.debug('Operation cancelled by user.');
    return;
  }

  logger.error('LocalHost AI error', err);

  const message =
    err instanceof Error ? err.message : 'An unexpected LocalHost AI error occurred.';

  if (err instanceof LocalHostAiError) {
    switch (err.code) {
      case 'SERVER_OFFLINE': {
        const action = await vscode.window.showErrorMessage(
          message,
          'Check Servers',
          'Open Settings',
          'Show Log'
        );
        await runAction(action, logger);
        return;
      }
      case 'NO_MODELS_FOUND':
      case 'MODEL_NOT_LOADED': {
        const action = await vscode.window.showWarningMessage(
          message,
          'Select Model',
          'Check Servers',
          'Show Log'
        );
        await runAction(action, logger);
        return;
      }
      case 'TIMEOUT': {
        const action = await vscode.window.showWarningMessage(
          vscode.l10n.t('{0} Try increasing localhostAI.requestTimeoutMs or reducing contextLength.', message),
          'Open Settings',
          'Show Log'
        );
        await runAction(action, logger);
        return;
      }
      case 'TOOLS_UNSUPPORTED':
      case 'NOT_A_CHAT_MODEL': {
        const action = await vscode.window.showWarningMessage(message, 'Select Model', 'Show Log');
        await runAction(action, logger);
        return;
      }
      case 'CONTEXT_OVERFLOW': {
        const action = await vscode.window.showWarningMessage(
          vscode.l10n.t('{0} Reduce localhostAI.contextLength or start a new chat.', message),
          'Open Settings',
          'Show Log'
        );
        await runAction(action, logger);
        return;
      }
      case 'OUT_OF_MEMORY': {
        const action = await vscode.window.showErrorMessage(
          vscode.l10n.t('{0} Try a smaller model or a lower quantization.', message),
          'Select Model',
          'Show Log'
        );
        await runAction(action, logger);
        return;
      }
      case 'INVALID_URL': {
        const action = await vscode.window.showErrorMessage(message, 'Open Settings', 'Show Log');
        await runAction(action, logger);
        return;
      }
      default:
        break;
    }
  }

  const action = await vscode.window.showErrorMessage(message, 'Show Log');
  await runAction(action, logger);
}

async function runAction(action: string | undefined, logger: Logger): Promise<void> {
  switch (action) {
    case 'Check Servers':
      await vscode.commands.executeCommand('localhostAI.checkServers');
      break;
    case 'Select Model':
      await vscode.commands.executeCommand('localhostAI.selectModel');
      break;
    case 'Open Settings':
      await vscode.commands.executeCommand('workbench.action.openSettings', 'localhostAI');
      break;
    case 'Show Log':
      logger.show();
      break;
    default:
      break;
  }
}
