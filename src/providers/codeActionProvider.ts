import * as vscode from 'vscode';

/**
 * Adds "Fix with LocalHost AI" to the lightbulb for errors/warnings, and LocalHost AI
 * refactor/docstring actions when code is selected.
 */
export class LocalHostCodeActionProvider implements vscode.CodeActionProvider {
  public static readonly providedCodeActionKinds = [
    vscode.CodeActionKind.QuickFix,
    vscode.CodeActionKind.RefactorRewrite,
  ];

  public provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];

    const problems = context.diagnostics.filter(
      (d) => d.severity <= vscode.DiagnosticSeverity.Warning
    );
    if (problems.length > 0 && wants(context, vscode.CodeActionKind.QuickFix)) {
      const target = problems.map((d) => d.range).reduce((a, b) => a.union(b));
      const label = problems.length === 1 ? truncate(problems[0].message, 60) : `${problems.length} problems`;
      const fix = new vscode.CodeAction(`Fix with LocalHost AI: ${label}`, vscode.CodeActionKind.QuickFix);
      fix.diagnostics = problems;
      fix.command = {
        command: 'localhostAI.fixProblems',
        title: 'Fix with LocalHost AI',
        arguments: [document.uri, target],
      };
      actions.push(fix);
    }

    if (!range.isEmpty && wants(context, vscode.CodeActionKind.RefactorRewrite)) {
      const refactor = new vscode.CodeAction('Refactor with LocalHost AI', vscode.CodeActionKind.RefactorRewrite);
      refactor.command = {
        command: 'localhostAI.refactorSelection',
        title: 'Refactor with LocalHost AI',
      };
      const docstring = new vscode.CodeAction('Add docstring with LocalHost AI', vscode.CodeActionKind.RefactorRewrite);
      docstring.command = {
        command: 'localhostAI.addDocstring',
        title: 'Add docstring with LocalHost AI',
      };
      actions.push(refactor, docstring);
    }

    return actions;
  }
}

function wants(context: vscode.CodeActionContext, kind: vscode.CodeActionKind): boolean {
  return !context.only || context.only.contains(kind) || kind.contains(context.only);
}

function truncate(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}
