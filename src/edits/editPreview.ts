import * as path from 'path';
import * as vscode from 'vscode';

export const PROPOSAL_SCHEME = 'localhostai-proposal';

type Decision = 'apply' | 'discard';

interface PendingProposal {
  content: string;
  resolve: (decision: Decision) => void;
}

/**
 * Serves read-only "proposed" documents for the diff editor and tracks the user's decision.
 */
class ProposalStore implements vscode.TextDocumentContentProvider {
  private readonly proposals = new Map<string, PendingProposal>();
  private counter = 0;

  public provideTextDocumentContent(uri: vscode.Uri): string {
    return this.proposals.get(uri.toString())?.content ?? '';
  }

  public create(fileName: string, content: string): { uri: vscode.Uri; decision: Promise<Decision> } {
    this.counter++;
    const uri = vscode.Uri.from({
      scheme: PROPOSAL_SCHEME,
      path: `/${this.counter}/${path.basename(fileName) || 'proposal'}`,
    });
    let resolve!: (decision: Decision) => void;
    const decision = new Promise<Decision>((r) => {
      resolve = r;
    });
    this.proposals.set(uri.toString(), { content, resolve });
    return { uri, decision };
  }

  public decide(uri: vscode.Uri | undefined, decision: Decision): boolean {
    const target = uri ?? this.activeProposalUri();
    if (!target) {
      return false;
    }
    const pending = this.proposals.get(target.toString());
    if (!pending) {
      return false;
    }
    pending.resolve(decision);
    return true;
  }

  public delete(uri: vscode.Uri): void {
    this.proposals.delete(uri.toString());
  }

  private activeProposalUri(): vscode.Uri | undefined {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    if (input instanceof vscode.TabInputTextDiff && input.modified.scheme === PROPOSAL_SCHEME) {
      return input.modified;
    }
    return undefined;
  }
}

const store = new ProposalStore();

/**
 * Registers the proposal content provider and the Apply/Discard editor-title commands.
 */
export function registerEditPreview(): vscode.Disposable[] {
  return [
    vscode.workspace.registerTextDocumentContentProvider(PROPOSAL_SCHEME, store),
    vscode.commands.registerCommand('localhostAI.applyProposal', (uri?: vscode.Uri) => {
      store.decide(uri instanceof vscode.Uri ? uri : undefined, 'apply');
    }),
    vscode.commands.registerCommand('localhostAI.discardProposal', (uri?: vscode.Uri) => {
      store.decide(uri instanceof vscode.Uri ? uri : undefined, 'discard');
    }),
  ];
}

export interface ProposedEdit {
  document: vscode.TextDocument;
  range: vscode.Range;
  newText: string;
  /** Document version when generation started; used to warn about concurrent edits. */
  documentVersion: number;
  title: string;
  preview: boolean;
}

/**
 * Applies a generated replacement, optionally after showing a side-by-side diff and
 * waiting for the user to Apply or Discard. Returns true when the edit was applied.
 */
export async function applyEditWithPreview(edit: ProposedEdit): Promise<boolean> {
  const { document, range, newText } = edit;

  if (edit.preview) {
    const original = document.getText();
    const startOffset = document.offsetAt(range.start);
    const endOffset = document.offsetAt(range.end);
    const proposed = original.slice(0, startOffset) + newText + original.slice(endOffset);

    const { uri, decision } = store.create(document.fileName, proposed);
    try {
      await vscode.commands.executeCommand('vscode.diff', document.uri, uri, `${edit.title} (proposed)`, {
        preview: true,
      });
      void vscode.window
        .showInformationMessage(`LocalHost AI: ${edit.title} — review the diff.`, 'Apply', 'Discard')
        .then((choice) => store.decide(uri, choice === 'Apply' ? 'apply' : 'discard'));

      const result = await decision;
      await closeDiffTabs(uri);
      if (result !== 'apply') {
        return false;
      }
    } finally {
      store.delete(uri);
    }
  }

  if (document.isClosed) {
    vscode.window.showWarningMessage('The target document was closed; the edit was not applied.');
    return false;
  }

  if (document.version !== edit.documentVersion) {
    const choice = await vscode.window.showWarningMessage(
      'The file changed while LocalHost AI was generating. Apply the replacement anyway?',
      'Apply',
      'Cancel'
    );
    if (choice !== 'Apply') {
      return false;
    }
  }

  const workspaceEdit = new vscode.WorkspaceEdit();
  workspaceEdit.replace(document.uri, range, newText);
  const applied = await vscode.workspace.applyEdit(workspaceEdit);
  if (!applied) {
    vscode.window.showWarningMessage('Could not apply the generated edit to the document.');
    return false;
  }

  if (edit.preview) {
    await vscode.window.showTextDocument(document, { preserveFocus: false, preview: false });
  }
  return true;
}

async function closeDiffTabs(proposalUri: vscode.Uri): Promise<void> {
  const target = proposalUri.toString();
  const tabs = vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .filter(
      (tab) => tab.input instanceof vscode.TabInputTextDiff && tab.input.modified.toString() === target
    );
  if (tabs.length > 0) {
    await vscode.window.tabGroups.close(tabs);
  }
}
