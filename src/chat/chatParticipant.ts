import * as vscode from 'vscode';
import { generateCommitMessage } from '../commands/commitMessage';
import { findCustomPrompt, renderCustomPrompt } from '../commands/customPrompts';
import { getSettings, type CustomPromptMode } from '../config/settings';
import { collectEditorContext, collectReferenceSnippets } from '../context/contextBuilder';
import { assemblePromptMessages } from '../context/tokenBudget';
import { buildNewFilePrompt } from '../prompts/prompts';
import { LocalHostAiError } from '../provider/errors';
import type { ChatMessage } from '../provider/types';
import { getGitApi, pickRepository } from '../services/git';
import {
  generate,
  resolveActiveModel,
  type ExtensionServices,
  type ResolvedModel,
} from '../services/llmSession';
import { extractFirstCodeBlockInfo, splitFirstWord, stripThinking } from '../utils/text';
import { addPendingAction, RUN_CHAT_ACTION_COMMAND } from './pendingActions';

export const CHAT_PARTICIPANT_ID = 'localhostai.chat';

/** What to offer under a response, besides the text itself. */
type ResponseAction = 'applyToSelection' | 'openInEditor' | 'none';

interface SelectionTarget {
  uri: vscode.Uri;
  range: vscode.Range;
  documentVersion: number;
  originalText: string;
  languageId: string;
}

/**
 * Registers the `@localhost` chat participant when the host editor supports `vscode.chat`.
 */
export function registerChatParticipant(services: ExtensionServices): vscode.Disposable | undefined {
  const { logger } = services;
  if (!vscode.chat || typeof vscode.chat.createChatParticipant !== 'function') {
    logger.warn('vscode.chat API is unavailable in this editor build; @localhost participant skipped.');
    return undefined;
  }

  const handleRequest = async (
    request: vscode.ChatRequest,
    chatContext: vscode.ChatContext,
    stream: vscode.ChatResponseStream,
    token: vscode.CancellationToken
  ): Promise<void> => {
    const resolved = await resolveActiveModel(services, { interactive: false });
    if (!resolved) {
      stream.markdown(
        'No local model is currently selected or detected.\n\n' +
          'Start **Ollama** (`http://localhost:11434`) or **LM Studio** (`http://localhost:1234`), ' +
          'then pick a model.'
      );
      stream.button({ command: 'localhostAI.selectModel', title: 'Select Local Model' });
      stream.button({ command: 'localhostAI.checkServers', title: 'Check Server Status' });
      return;
    }

    const controller = new AbortController();
    const cancelSub = token.onCancellationRequested(() => controller.abort());

    try {
      if (request.command === 'commit') {
        await handleCommit(services, resolved, stream, controller.signal);
        return;
      }

      const editor = vscode.window.activeTextEditor;
      const target = captureSelection(editor);

      let userPrompt: string;
      let action: ResponseAction;
      if (request.command === 'prompt') {
        const prepared = await prepareCustomPrompt(request.prompt, editor, stream);
        if (!prepared) {
          return;
        }
        userPrompt = prepared.prompt;
        action = modeToAction(prepared.mode);
      } else {
        userPrompt = formatSlashCommandPrompt(request.command, request.prompt, editor?.document.languageId);
        action = commandToAction(request.command);
      }

      const editorContext = collectEditorContext({
        includeOpenFiles: request.references.length === 0,
        maxOpenFiles: 3,
        includeDiagnostics: request.command === 'fix',
      });
      const references = await collectReferenceSnippets(request.references);
      for (const uri of [...references.uris, ...editorContext.referencedUris]) {
        stream.reference(uri);
      }

      const history = request.command === 'new' ? [] : extractChatHistory(chatContext.history);
      const messages = assemblePromptMessages({
        systemPrompt: resolved.params.systemPrompt,
        userPrompt,
        history,
        contextSnippets: [...references.snippets, ...editorContext.snippets],
        contextLength: resolved.params.contextLength,
        maxResponseTokens: resolved.params.maxResponseTokens,
      });

      stream.progress(`Streaming from ${resolved.model.providerLabel} (${resolved.model.modelId})...`);
      const fullText = await generate(resolved, logger, {
        messages,
        signal: controller.signal,
        onToken: (chunk) => stream.markdown(chunk),
      });

      offerResponseActions(stream, fullText, action, target, editor?.document.languageId);
    } catch (err) {
      if (err instanceof LocalHostAiError && err.code === 'ABORTED') {
        stream.markdown('\n\n_Generation stopped._');
        return;
      }

      logger.error('Chat participant request failed', err);
      const message = err instanceof Error ? err.message : String(err);
      stream.markdown(`\n\n**LocalHost AI Error:** ${message}`);

      if (err instanceof LocalHostAiError) {
        if (err.code === 'SERVER_OFFLINE') {
          stream.button({ command: 'localhostAI.checkServers', title: 'Check Server Status' });
        } else if (err.code === 'MODEL_NOT_LOADED' || err.code === 'NO_MODELS_FOUND') {
          stream.button({ command: 'localhostAI.selectModel', title: 'Select Local Model' });
        }
      }
      stream.button({ command: 'localhostAI.showOutput', title: 'Show Output Log' });
    } finally {
      cancelSub.dispose();
    }
  };

  const handler: vscode.ChatRequestHandler = async (request, chatContext, stream, token) => {
    await handleRequest(request, chatContext, stream, token);
    return { metadata: { command: request.command } };
  };

  const participant = vscode.chat.createChatParticipant(CHAT_PARTICIPANT_ID, handler);
  participant.iconPath = vscode.Uri.joinPath(services.context.extensionUri, 'media', 'icon.png');
  participant.followupProvider = {
    provideFollowups(result: vscode.ChatResult & { metadata?: { command?: string } }) {
      const command = result.metadata?.command;
      if (command === 'explain') {
        return [{ prompt: 'Write unit tests for this code', command: 'tests', label: 'Generate tests' }];
      }
      return [];
    },
  };
  return participant;
}

function captureSelection(editor: vscode.TextEditor | undefined): SelectionTarget | undefined {
  if (!editor || editor.selection.isEmpty) {
    return undefined;
  }
  const scheme = editor.document.uri.scheme;
  if (scheme !== 'file' && scheme !== 'untitled') {
    return undefined;
  }
  return {
    uri: editor.document.uri,
    range: new vscode.Range(editor.selection.start, editor.selection.end),
    documentVersion: editor.document.version,
    originalText: editor.document.getText(editor.selection),
    languageId: editor.document.languageId,
  };
}

function commandToAction(command: string | undefined): ResponseAction {
  switch (command) {
    case 'refactor':
    case 'docstring':
    case 'fix':
      return 'applyToSelection';
    case 'tests':
    case 'new':
      return 'openInEditor';
    default:
      return 'none';
  }
}

function modeToAction(mode: CustomPromptMode): ResponseAction {
  return mode === 'replace' ? 'applyToSelection' : mode === 'newFile' ? 'openInEditor' : 'none';
}

function offerResponseActions(
  stream: vscode.ChatResponseStream,
  fullText: string,
  action: ResponseAction,
  target: SelectionTarget | undefined,
  activeLanguageId: string | undefined
): void {
  if (action === 'none') {
    return;
  }
  const block = extractFirstCodeBlockInfo(stripThinking(fullText));
  if (!block || !block.code.trim()) {
    return;
  }

  if (action === 'applyToSelection' && target) {
    const id = addPendingAction({
      kind: 'applyEdit',
      uri: target.uri,
      range: target.range,
      code: block.code,
      documentVersion: target.documentVersion,
      originalText: target.originalText,
      title: 'Apply chat suggestion',
    });
    stream.button({ command: RUN_CHAT_ACTION_COMMAND, title: 'Apply to Selection', arguments: [id] });
  }

  const language = normalizeLanguageId(block.language) ?? target?.languageId ?? activeLanguageId ?? 'plaintext';
  const id = addPendingAction({ kind: 'openFile', language, code: block.code });
  stream.button({ command: RUN_CHAT_ACTION_COMMAND, title: 'Open in New Editor', arguments: [id] });
}

async function handleCommit(
  services: ExtensionServices,
  resolved: ResolvedModel,
  stream: vscode.ChatResponseStream,
  signal: AbortSignal
): Promise<void> {
  const api = await getGitApi();
  const repo = api ? await pickRepository(api) : undefined;
  if (!repo) {
    stream.markdown('No Git repository found in this workspace.');
    return;
  }

  stream.progress('Reading changes...');
  stream.markdown('```text\n');
  const result = await generateCommitMessage(repo, resolved, services.logger, {
    signal,
    onToken: (token) => stream.markdown(token),
  });
  stream.markdown('\n```\n');

  if (!result) {
    stream.markdown('There are no changes to describe.');
    return;
  }
  if (!result.staged) {
    stream.markdown('_Nothing is staged, so this describes all working-tree changes._\n');
  }
  const id = addPendingAction({ kind: 'setCommitMessage', repoRoot: repo.rootUri, message: result.message });
  stream.button({ command: RUN_CHAT_ACTION_COMMAND, title: 'Use as Commit Message', arguments: [id] });
}

async function prepareCustomPrompt(
  rawPrompt: string,
  editor: vscode.TextEditor | undefined,
  stream: vscode.ChatResponseStream
): Promise<{ prompt: string; mode: CustomPromptMode } | undefined> {
  const { first, rest } = splitFirstWord(rawPrompt);
  const custom = first ? findCustomPrompt(first) : undefined;
  if (!custom) {
    const available = getSettings().customPrompts;
    if (available.length === 0) {
      stream.markdown(
        'No custom prompts are defined yet. Add them to `localhostAI.customPrompts` in your settings, e.g.\n\n' +
          '```json\n"localhostAI.customPrompts": [\n  { "name": "review", "prompt": "Review this ${language} code for bugs:\\n${selection}" }\n]\n```'
      );
    } else {
      stream.markdown(
        `${first ? `Unknown prompt \`${first}\`. ` : ''}Usage: \`/prompt <name> [input]\`. Available prompts:\n\n` +
          available.map((p) => `- \`${p.name}\`${p.description ? ` — ${p.description}` : ''}`).join('\n')
      );
    }
    stream.button({
      command: 'workbench.action.openSettingsJson',
      title: 'Edit Custom Prompts',
      arguments: [{ revealSetting: { key: 'localhostAI.customPrompts' } }],
    });
    return undefined;
  }

  const prompt = await renderCustomPrompt(custom, editor, rest);
  return prompt === undefined ? undefined : { prompt, mode: custom.mode };
}

export function formatSlashCommandPrompt(command: string | undefined, rawPrompt: string, languageId?: string): string {
  const prompt = rawPrompt.trim();
  const applyHint = ' Put the complete replacement for the selected code in the first fenced code block.';
  switch (command) {
    case 'explain':
      return prompt
        ? `Explain the selected/active code with focus on: ${prompt}`
        : 'Explain what the selected/active code does, its inputs/outputs, and any edge cases.';
    case 'refactor':
      return (
        (prompt
          ? `Refactor the selected/active code with this goal: ${prompt}`
          : 'Suggest a clean, idiomatic refactoring for the selected/active code and explain why.') + applyHint
      );
    case 'docstring':
      return (
        (prompt
          ? `Write documentation comments for the selected/active code. Extra instructions: ${prompt}`
          : 'Write idiomatic documentation comments / docstrings for the selected/active code.') + applyHint
      );
    case 'fix':
      return (
        (prompt
          ? `Fix this problem in the selected/active code: ${prompt}`
          : 'Find and fix the problems in the selected/active code, using the problems reported by the editor if any.') +
        ' Briefly explain the cause.' +
        applyHint
      );
    case 'tests':
      return (
        'Write thorough unit tests for the selected/active code, covering normal behavior, edge cases, and errors. ' +
        'Use the testing framework the project appears to use. Put the complete test file in a single fenced code block.' +
        (prompt ? ` Extra instructions: ${prompt}` : '')
      );
    case 'new':
      return buildNewFilePrompt(prompt || 'a useful starter file for this project', languageId);
    default:
      return prompt || 'Help me with the active code.';
  }
}

const FENCE_LANGUAGE_ALIASES: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescriptreact',
  js: 'javascript',
  jsx: 'javascriptreact',
  py: 'python',
  rb: 'ruby',
  rs: 'rust',
  sh: 'shellscript',
  bash: 'shellscript',
  zsh: 'shellscript',
  shell: 'shellscript',
  ps1: 'powershell',
  cs: 'csharp',
  'c#': 'csharp',
  'c++': 'cpp',
  kt: 'kotlin',
  yml: 'yaml',
  md: 'markdown',
};

function normalizeLanguageId(tag: string | undefined): string | undefined {
  if (!tag) {
    return undefined;
  }
  const lower = tag.toLowerCase();
  return FENCE_LANGUAGE_ALIASES[lower] ?? lower;
}

function extractChatHistory(
  history: ReadonlyArray<vscode.ChatRequestTurn | vscode.ChatResponseTurn>
): ChatMessage[] {
  const messages: ChatMessage[] = [];

  for (const turn of history) {
    if (turn instanceof vscode.ChatRequestTurn) {
      const content = turn.prompt.trim();
      if (content) {
        messages.push({ role: 'user', content });
      }
    } else if (turn instanceof vscode.ChatResponseTurn) {
      const parts: string[] = [];
      for (const part of turn.response) {
        if (part instanceof vscode.ChatResponseMarkdownPart) {
          parts.push(part.value.value);
        }
      }
      // Reasoning is not replayed: it wastes context and confuses later turns.
      const combined = stripThinking(parts.join('')).trim();
      if (combined) {
        messages.push({ role: 'assistant', content: combined });
      }
    }
  }

  return messages;
}
