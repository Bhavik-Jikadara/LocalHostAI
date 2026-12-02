import * as path from 'path';
import * as vscode from 'vscode';
import type { ContextSnippet } from './tokenBudget';

export interface BuiltEditorContext {
  snippets: ContextSnippet[];
  referencedUris: vscode.Uri[];
  activeLanguageId: string;
  selectedText: string;
}

const SENSITIVE_FILENAME_PATTERNS = [/^\.env(\.|$)/i, /\.pem$/i, /\.key$/i, /id_rsa/i];

function isSafeContextDocument(doc: vscode.TextDocument): boolean {
  if (doc.uri.scheme !== 'file' && doc.uri.scheme !== 'untitled') {
    return false;
  }
  const baseName = path.basename(doc.fileName);
  return !SENSITIVE_FILENAME_PATTERNS.some((pattern) => pattern.test(baseName));
}

/**
 * Extracts a window of lines around the active selection so 7B models get local context
 * without flooding their context window.
 */
function getActiveFileSurroundingSnippet(
  editor: vscode.TextEditor,
  surroundingRadiusLines = 40
): string {
  const doc = editor.document;
  if (editor.selection.isEmpty) {
    return doc.getText();
  }

  const startLine = Math.max(0, editor.selection.start.line - surroundingRadiusLines);
  const endLine = Math.min(doc.lineCount - 1, editor.selection.end.line + surroundingRadiusLines);
  const range = new vscode.Range(startLine, 0, endLine, doc.lineAt(endLine).text.length);
  return doc.getText(range);
}

/**
 * Collects prioritized workspace, active editor, selection, and open file snippets
 * to pass into assemblePromptMessages().
 */
export function collectEditorContext(options?: {
  includeOpenFiles?: boolean;
  maxOpenFiles?: number;
}): BuiltEditorContext {
  const includeOpenFiles = options?.includeOpenFiles ?? true;
  const maxOpenFiles = options?.maxOpenFiles ?? 3;

  const snippets: ContextSnippet[] = [];
  const referencedUris: vscode.Uri[] = [];

  const editor = vscode.window.activeTextEditor;
  const workspaceNames = vscode.workspace.workspaceFolders?.map((f) => f.name).join(', ');
  if (workspaceNames) {
    snippets.push({
      label: 'Workspace',
      content: `Workspace folders: ${workspaceNames}`,
      priority: 4,
    });
  }

  let activeLanguageId = 'plaintext';
  let selectedText = '';

  if (editor && isSafeContextDocument(editor.document)) {
    const doc = editor.document;
    activeLanguageId = doc.languageId;
    const relativePath = vscode.workspace.asRelativePath(doc.uri, false);
    referencedUris.push(doc.uri);

    if (!editor.selection.isEmpty) {
      selectedText = doc.getText(editor.selection);
      const startLine = editor.selection.start.line + 1;
      const endLine = editor.selection.end.line + 1;
      snippets.push({
        label: `Selected code (${relativePath}:${startLine}-${endLine}, ${doc.languageId})`,
        content: `\`\`\`${doc.languageId}\n${selectedText}\n\`\`\``,
        priority: 1,
      });
    }

    const surrounding = getActiveFileSurroundingSnippet(editor);
    if (surrounding.trim()) {
      snippets.push({
        label: `Active file (${relativePath}, ${doc.languageId})`,
        content: `\`\`\`${doc.languageId}\n${surrounding}\n\`\`\``,
        priority: 2,
      });
    }
  }

  if (includeOpenFiles) {
    const activeUriString = editor?.document.uri.toString();
    let added = 0;

    for (const doc of vscode.workspace.textDocuments) {
      if (added >= maxOpenFiles) {
        break;
      }
      if (!isSafeContextDocument(doc)) {
        continue;
      }
      if (doc.uri.toString() === activeUriString) {
        continue;
      }
      const text = doc.getText().trim();
      if (!text) {
        continue;
      }

      const relPath = vscode.workspace.asRelativePath(doc.uri, false);
      snippets.push({
        label: `Open file (${relPath}, ${doc.languageId})`,
        content: `\`\`\`${doc.languageId}\n${text}\n\`\`\``,
        priority: 3,
      });
      referencedUris.push(doc.uri);
      added++;
    }
  }

  return {
    snippets,
    referencedUris,
    activeLanguageId,
    selectedText,
  };
}
