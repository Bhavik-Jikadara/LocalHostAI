/**
 * Project rules: instructions a team writes once (AGENTS.md, .localhostai/rules/*.md) that are
 * added to every chat, agent and edit prompt for that workspace.
 * This module must not import `vscode` so it can be unit tested in plain Node.
 */

/** Files read, in this order. Directories end with a slash: every *.md inside is read. */
export const PROJECT_RULE_SOURCES = ['AGENTS.md', '.localhostai/rules.md', '.localhostai/rules/'] as const;

export interface RuleFile {
  /** Workspace-relative path, forward slashes. */
  path: string;
  content: string;
}

/**
 * Builds the system-prompt section for the rule files, keeping the total under `maxChars`.
 * Returns '' when there is nothing to add.
 */
export function formatProjectRules(files: readonly RuleFile[], maxChars: number): string {
  const usable = files.map((f) => ({ ...f, content: f.content.trim() })).filter((f) => f.content);
  if (usable.length === 0 || maxChars <= 0) {
    return '';
  }
  const header =
    'Project rules (from the workspace; follow them unless the user asks otherwise):';
  let out = header;
  for (const file of usable) {
    const block = `\n\n--- ${file.path} ---\n${file.content}`;
    const room = maxChars - out.length;
    if (room <= 80) {
      out += `\n\n[More rule files were left out to fit the context.]`;
      break;
    }
    out += block.length <= room ? block : `${block.slice(0, room - 40)}\n[rules truncated]`;
  }
  return out;
}

/** Appends the rules section to a system prompt. */
export function withProjectRules(systemPrompt: string, rules: string): string {
  return rules ? `${systemPrompt.trim()}\n\n${rules}` : systemPrompt;
}
