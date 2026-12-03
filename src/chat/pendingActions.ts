import * as vscode from 'vscode';
import { applyEditWithPreview } from '../edits/editPreview';
import { getGitApi } from '../services/git';
import { getSettings } from '../config/settings';

/**
 * Actions offered as buttons under chat responses. Payloads stay in the extension host
 * (keyed by id) so only a short string travels through the chat UI.
 */
export type PendingChatAction =
  | {
      kind: 'applyEdit';
      uri: vscode.Uri;
      range: vscode.Range;
      code: string;
      documentVersion: number;
      /** Text of the range when the action was offered. */
      originalText?: string;
      title: string;
    }
  | { kind: 'openFile'; language: string; code: string }
  | { kind: 'setCommitMessage'; repoRoot: vscode.Uri; message: string };

const MAX_PENDING = 50;
const pending = new Map<string, PendingChatAction>();
let counter = 0;

export const RUN_CHAT_ACTION_COMMAND = 'localhostAI.chat.runAction';

export function addPendingAction(action: PendingChatAction): string {
  const id = `a${++counter}`;
  pending.set(id, action);
  if (pending.size > MAX_PENDING) {
    const oldest = pending.keys().next().value;
    if (oldest !== undefined) {
      pending.delete(oldest);
    }
  }
  return id;
}

export function registerChatActionCommand(): vscode.Disposable {
  return vscode.commands.registerCommand(RUN_CHAT_ACTION_COMMAND, async (id: unknown) => {
    const action = typeof id === 'string' ? pending.get(id) : undefined;
    if (!action) {
      vscode.window.showInformationMessage(vscode.l10n.t('This LocalHost AI action has expired. Ask again to regenerate it.'));
      return;
    }

    switch (action.kind) {
      case 'applyEdit': {
        const document = await vscode.workspace.openTextDocument(action.uri);
        const applied = await applyEditWithPreview({
          document,
          range: action.range,
          newText: action.code,
          documentVersion: action.documentVersion,
          originalText: action.originalText,
          title: action.title,
          preview: getSettings().previewEdits,
        });
        if (applied) {
          pending.delete(id as string);
        }
        return;
      }
      case 'openFile': {
        const doc = await vscode.workspace.openTextDocument({ language: action.language, content: action.code });
        await vscode.window.showTextDocument(doc, { preview: false });
        return;
      }
      case 'setCommitMessage': {
        const api = await getGitApi();
        const repo = api?.getRepository(action.repoRoot);
        if (!repo) {
          vscode.window.showWarningMessage(vscode.l10n.t('LocalHost AI: The Git repository is no longer available.'));
          return;
        }
        repo.inputBox.value = action.message;
        await vscode.commands.executeCommand('workbench.view.scm');
        return;
      }
    }
  });
}
