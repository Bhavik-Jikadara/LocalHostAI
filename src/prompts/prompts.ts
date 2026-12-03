/**
 * Prompt builders shared by editor commands and the `@localhost` chat participant.
 * This module must not import `vscode` so it can be unit tested in plain Node.
 */

import { fenceCode } from '../utils/text';

export type EditActionKind = 'refactor' | 'docstring' | 'fix';

export interface DiagnosticSummary {
  severity: 'error' | 'warning' | 'info' | 'hint';
  line: number;
  message: string;
  source?: string;
}

function fence(languageId: string, code: string): string {
  return fenceCode(languageId, code);
}

export function formatDiagnostics(diagnostics: readonly DiagnosticSummary[]): string {
  return diagnostics
    .map((d) => `- [${d.severity}] line ${d.line}${d.source ? ` (${d.source})` : ''}: ${d.message}`)
    .join('\n');
}

export function buildExplainPrompt(languageId: string, code: string): string {
  return (
    `Explain the following ${languageId} code clearly and concisely. ` +
    `Cover purpose, key logic, and notable edge cases.\n\n${fence(languageId, code)}`
  );
}

/**
 * Builds a prompt for edits whose output replaces the original code verbatim.
 */
export function buildEditPrompt(
  kind: EditActionKind,
  languageId: string,
  code: string,
  diagnostics: readonly DiagnosticSummary[] = []
): string {
  switch (kind) {
    case 'refactor':
      return (
        `Refactor the following ${languageId} code for clarity, maintainability, and correctness while preserving behavior. ` +
        `Return ONLY the refactored ${languageId} code with no surrounding explanation.\n\n${fence(languageId, code)}`
      );
    case 'docstring':
      return (
        `Add an idiomatic docstring / documentation comment to the following ${languageId} code. ` +
        `Return ONLY the resulting ${languageId} code (documentation comment plus original code unchanged), ` +
        `with no surrounding explanation.\n\n${fence(languageId, code)}`
      );
    case 'fix': {
      const problems = diagnostics.length > 0
        ? `The editor reports these problems:\n${formatDiagnostics(diagnostics)}\n\n`
        : 'Find and fix any bugs in it.\n\n';
      return (
        `Fix the following ${languageId} code. ${problems}` +
        `Make the smallest change that resolves the problems and keep the existing style and indentation. ` +
        `Return ONLY the corrected ${languageId} code that replaces the snippet below, with no explanation.\n\n` +
        fence(languageId, code)
      );
    }
  }
}

export function buildTestsPrompt(
  languageId: string,
  fileName: string,
  code: string,
  framework: string | undefined
): string {
  const frameworkHint = framework
    ? `Use ${framework}, which this project already uses.`
    : 'Use the most common testing framework for this language.';
  return (
    `Write thorough unit tests for the following ${languageId} code from \`${fileName}\`. ${frameworkHint} ` +
    `Cover normal behavior, edge cases, and error handling. Include the necessary imports. ` +
    `Return ONLY the complete test file as ${languageId} code, with no explanation.\n\n${fence(languageId, code)}`
  );
}

export function buildCommitMessagePrompt(diff: string, recentSubjects: readonly string[] = []): string {
  const style = recentSubjects.length > 0
    ? `Match the style of these recent commit subjects from this repository:\n${recentSubjects.map((s) => `- ${s}`).join('\n')}\n\n`
    : 'Use the Conventional Commits style (e.g. "feat: ...", "fix: ...").\n\n';
  return (
    'Write a git commit message for the following diff. ' +
    'The first line is an imperative summary of at most 72 characters. ' +
    'If the change is non-trivial, add a blank line and a short body explaining what changed and why. ' +
    `Return ONLY the commit message, with no code fences or commentary.\n\n${style}` +
    `\`\`\`diff\n${diff}\n\`\`\``
  );
}

export function buildNewFilePrompt(description: string, languageHint: string | undefined): string {
  const lang = languageHint && languageHint !== 'plaintext' ? ` Prefer ${languageHint} unless the request says otherwise.` : '';
  return (
    `Create a new file for the following request.${lang} ` +
    'Start with one short sentence describing the file, then put the complete file contents in a single fenced code block.\n\n' +
    `Request: ${description}`
  );
}

/**
 * Prompt for inline chat (Ctrl+I): rewrite the selection, or generate code to insert at the cursor.
 */
export function buildInlineEditPrompt(options: {
  instruction: string;
  languageId: string;
  selection?: string;
  before: string;
  after: string;
}): string {
  const { instruction, languageId, selection, before, after } = options;
  const surrounding =
    `Code before the ${selection !== undefined ? 'selection' : 'cursor'}:\n${fence(languageId, before)}\n\n` +
    `Code after the ${selection !== undefined ? 'selection' : 'cursor'}:\n${fence(languageId, after)}\n\n`;
  if (selection !== undefined) {
    return (
      `${surrounding}Selected ${languageId} code:\n${fence(languageId, selection)}\n\n` +
      `Instruction: ${instruction}\n\n` +
      `Rewrite the selected code to follow the instruction. Keep the surrounding indentation. ` +
      `Return ONLY the new code that replaces the selection, with no explanation.`
    );
  }
  return (
    `${surrounding}Instruction: ${instruction}\n\n` +
    `Write the ${languageId} code to insert at the cursor, matching the surrounding indentation and style. ` +
    `Return ONLY the code to insert, with no explanation.`
  );
}
