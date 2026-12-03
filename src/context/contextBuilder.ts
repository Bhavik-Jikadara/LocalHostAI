import * as vscode from 'vscode';
import type { DiagnosticSummary } from '../prompts/prompts';
import { isSensitiveFileName } from '../utils/sensitive';
import type { ContextSnippet } from './tokenBudget';

export { isSensitiveFileName };

export interface BuiltEditorContext {
  snippets: ContextSnippet[];
  referencedUris: vscode.Uri[];
  activeLanguageId: string;
  selectedText: string;
}

/** Radius (in lines) of surrounding code sent around a selection or the cursor. */
const SURROUNDING_RADIUS_LINES = 40;
/** Files longer than this are sent as a window around the cursor instead of in full. */
const FULL_FILE_MAX_LINES = 300;
const CURSOR_WINDOW_RADIUS_LINES = 120;

const SELECTION_OMITTED_MARKER = '[... selected code omitted here; see "Selected code" above ...]';

function isSafeContextDocument(doc: vscode.TextDocument): boolean {
  if (doc.uri.scheme !== 'file' && doc.uri.scheme !== 'untitled') {
    return false;
  }
  return !isSensitiveFileName(doc.fileName);
}

function lineRangeText(doc: vscode.TextDocument, startLine: number, endLine: number): string {
  if (endLine < startLine) {
    return '';
  }
  return doc.getText(new vscode.Range(startLine, 0, endLine, doc.lineAt(endLine).text.length));
}

/**
 * Extracts the code around the active selection (with the selection itself replaced by a
 * marker, since it is already sent as its own snippet) or around the cursor for large files.
 */
function getActiveFileSurroundingSnippet(editor: vscode.TextEditor): string {
  const doc = editor.document;
  const lastLine = doc.lineCount - 1;

  if (editor.selection.isEmpty) {
    if (doc.lineCount <= FULL_FILE_MAX_LINES) {
      return doc.getText();
    }
    const cursor = editor.selection.active.line;
    const start = Math.max(0, cursor - CURSOR_WINDOW_RADIUS_LINES);
    const end = Math.min(lastLine, cursor + CURSOR_WINDOW_RADIUS_LINES);
    return lineRangeText(doc, start, end);
  }

  const selStart = editor.selection.start.line;
  const selEnd = editor.selection.end.line;
  const before = lineRangeText(doc, Math.max(0, selStart - SURROUNDING_RADIUS_LINES), selStart - 1);
  const after = lineRangeText(doc, selEnd + 1, Math.min(lastLine, selEnd + SURROUNDING_RADIUS_LINES));
  return [before, SELECTION_OMITTED_MARKER, after].filter((part) => part.length > 0).join('\n');
}

/**
 * Collects prioritized workspace, active editor, selection, and open file snippets
 * to pass into assemblePromptMessages().
 */
export function collectEditorContext(options?: {
  includeOpenFiles?: boolean;
  maxOpenFiles?: number;
  includeDiagnostics?: boolean;
  /** Editor to use instead of the active one (e.g. when chat runs in an editor tab). Null = none. */
  editor?: vscode.TextEditor | null;
  /** Add the selection as a snippet (off when the prompt already contains it). Default true. */
  includeSelection?: boolean;
}): BuiltEditorContext {
  const includeOpenFiles = options?.includeOpenFiles ?? true;
  const maxOpenFiles = options?.maxOpenFiles ?? 3;

  const snippets: ContextSnippet[] = [];
  const referencedUris: vscode.Uri[] = [];

  const editor = options?.editor === undefined ? vscode.window.activeTextEditor : options.editor ?? undefined;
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

    if (!editor.selection.isEmpty && options?.includeSelection !== false) {
      selectedText = doc.getText(editor.selection);
      const startLine = editor.selection.start.line + 1;
      const endLine = editor.selection.end.line + 1;
      snippets.push({
        label: `Selected code (${relativePath}:${startLine}-${endLine}, ${doc.languageId})`,
        content: `\`\`\`${doc.languageId}\n${selectedText}\n\`\`\``,
        priority: 1,
      });
    }

    if (options?.includeDiagnostics) {
      const range = editor.selection.isEmpty
        ? new vscode.Range(0, 0, doc.lineCount, 0)
        : expandToFullLines(doc, editor.selection);
      const diagnostics = getDiagnosticSummaries(doc, range);
      if (diagnostics.length > 0) {
        snippets.push({
          label: `Problems reported by the editor (${relativePath})`,
          content: diagnostics
            .map((d) => `- [${d.severity}] line ${d.line}${d.source ? ` (${d.source})` : ''}: ${d.message}`)
            .join('\n'),
          priority: 1,
        });
      }
    }

    const surrounding = getActiveFileSurroundingSnippet(editor);
    if (surrounding.trim() && surrounding.trim() !== SELECTION_OMITTED_MARKER) {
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

/**
 * Resolves explicit chat references (`#file`, `#selection`, pasted symbols) into context snippets.
 * Explicit references are included even for files the automatic context skips, since the user
 * chose them, but they still go through the normal token budget.
 */
export async function collectReferenceSnippets(
  references: readonly vscode.ChatPromptReference[]
): Promise<{ snippets: ContextSnippet[]; uris: vscode.Uri[] }> {
  const snippets: ContextSnippet[] = [];
  const uris: vscode.Uri[] = [];

  for (const ref of references) {
    try {
      const value = ref.value;
      if (value instanceof vscode.Location) {
        const doc = await vscode.workspace.openTextDocument(value.uri);
        const rel = vscode.workspace.asRelativePath(value.uri, false);
        const lines = `${value.range.start.line + 1}-${value.range.end.line + 1}`;
        snippets.push({
          label: `Referenced code (${rel}:${lines}, ${doc.languageId})`,
          content: `\`\`\`${doc.languageId}\n${doc.getText(value.range)}\n\`\`\``,
          priority: 1,
        });
        uris.push(value.uri);
      } else if (value instanceof vscode.Uri) {
        const doc = await vscode.workspace.openTextDocument(value);
        const rel = vscode.workspace.asRelativePath(value, false);
        snippets.push({
          label: `Referenced file (${rel}, ${doc.languageId})`,
          content: `\`\`\`${doc.languageId}\n${doc.getText()}\n\`\`\``,
          priority: 1,
        });
        uris.push(value);
      } else if (typeof value === 'string' && value.trim()) {
        snippets.push({
          label: `Reference (${ref.modelDescription ?? ref.id})`,
          content: value,
          priority: 1,
        });
      }
    } catch {
      // Unreadable references (deleted file, folder, binary) are skipped silently.
    }
  }

  return { snippets, uris };
}

export function expandToFullLines(doc: vscode.TextDocument, range: vscode.Range): vscode.Range {
  const endLine =
    range.end.character === 0 && range.end.line > range.start.line ? range.end.line - 1 : range.end.line;
  return new vscode.Range(range.start.line, 0, endLine, doc.lineAt(endLine).text.length);
}

const SEVERITY_NAMES: Record<vscode.DiagnosticSeverity, DiagnosticSummary['severity']> = {
  [vscode.DiagnosticSeverity.Error]: 'error',
  [vscode.DiagnosticSeverity.Warning]: 'warning',
  [vscode.DiagnosticSeverity.Information]: 'info',
  [vscode.DiagnosticSeverity.Hint]: 'hint',
};

export function summarizeDiagnostics(diagnostics: readonly vscode.Diagnostic[]): DiagnosticSummary[] {
  return diagnostics.map((d) => ({
    severity: SEVERITY_NAMES[d.severity],
    line: d.range.start.line + 1,
    message: d.message,
    source: d.source,
  }));
}

/** Errors and warnings intersecting `range`, most severe first. */
export function getDiagnosticSummaries(doc: vscode.TextDocument, range: vscode.Range): DiagnosticSummary[] {
  const diagnostics = vscode.languages
    .getDiagnostics(doc.uri)
    .filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning && d.range.intersection(range))
    .sort((a, b) => a.severity - b.severity || a.range.start.line - b.range.start.line)
    .slice(0, 20);
  return summarizeDiagnostics(diagnostics);
}
