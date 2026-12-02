/**
 * System prompt for agent mode. Kept short and concrete because 7B–14B local models follow
 * terse, rule-style instructions better than long prose.
 * This module must not import `vscode` so it can be unit tested in plain Node.
 */
export function buildAgentSystemPrompt(options: {
  basePrompt: string;
  workspaceName: string;
  platform: string;
  shell: string;
  activeFile?: string;
}): string {
  return [
    options.basePrompt.trim(),
    '',
    'You are working as a coding agent inside the user\'s VS Code workspace.',
    `Workspace: "${options.workspaceName}". OS: ${options.platform}. Shell: ${options.shell}.`,
    options.activeFile ? `The user's active file is ${options.activeFile}.` : '',
    '',
    'Rules:',
    '- Use the provided tools to look at the code before changing it. Do not guess file contents.',
    '- All paths are relative to the workspace root.',
    '- To change an existing file, prefer edit_file with an exact, unique old_string copied from read_file output.',
    '- Use write_file only for new files or complete rewrites of small files.',
    '- The user approves every edit and command; if one is rejected, do not repeat it — adjust or ask.',
    '- Run builds or tests with run_command when that helps verify your change. Never start servers or watchers.',
    '- Call tools one step at a time and wait for each result.',
    '- When the task is done, reply with a short summary of what you changed and anything the user should check.',
  ]
    .filter((line, i, all) => line !== '' || all[i - 1] !== '')
    .join('\n');
}
