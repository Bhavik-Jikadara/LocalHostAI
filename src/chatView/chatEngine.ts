import * as vscode from 'vscode';
import { buildAgentSystemPrompt } from '../agent/agentPrompt';
import { filesTouched, planRevert } from '../agent/checkpointPlan';
import { CheckpointStore, type TurnRecorder } from '../agent/checkpoints';
import { fitAgentMessages } from '../agent/history';
import { toWorkspaceRelative } from '../agent/paths';
import {
  AGENT_TOOLS,
  CODEBASE_SEARCH_TOOL,
  describeToolCall,
  getAgentSettings,
  runAgentTool,
  type ApprovalRequest,
} from '../agent/tools';
import { formatSlashCommandPrompt } from '../chat/chatParticipant';
import { generateCommitMessage } from '../commands/commitMessage';
import { findCustomPrompt, renderCustomPrompt } from '../commands/customPrompts';
import { extractCodebaseQuery } from '../codebase/chunker';
import { rankMentionPaths } from '../codebase/mentions';
import { CodebaseIndexManager } from '../codebase/codebaseIndex';
import { McpManager } from '../mcp/mcpManager';
import { getSettings, resolveModelParameters } from '../config/settings';
import { collectEditorContext, isSensitiveFileName } from '../context/contextBuilder';
import {
  contextMeter,
  imageMimeForPath,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  toImageDataUrl,
  validateImageDataUrl,
} from '../context/media';
import { assemblePromptMessages, estimateTokens, trimTextToTokens, type ContextSnippet } from '../context/tokenBudget';
import { applyEditWithPreview, openProposedFileDiff, type FileDiffHandle } from '../edits/editPreview';
import { LocalHostAiError } from '../provider/errors';
import { OpenAiCompatibleClient } from '../provider/openAiCompatibleClient';
import type { ChatMessage } from '../provider/types';
import { getGitApi, pickRepository } from '../services/git';
import { resolveActiveModel, type ExtensionServices, type ResolvedModel } from '../services/llmSession';
import { fenceCode, splitFirstWord, stripThinking } from '../utils/text';
import {
  modelNoticeFor,
  normalizeStoredError,
  noModelError,
  notAChatModelError,
  presentError,
  toolsUnsupportedError,
  visionUnsupportedError,
  type ErrorContext,
} from './errorPresenter';
import {
  ConversationStore,
  newId,
  toUiMessage,
  type Conversation,
  type StoredMessage,
} from './conversationStore';
import type {
  ChatMode,
  CodeActionType,
  ContextChip,
  ExtensionToWebview,
  MentionItem,
  SlashCommandInfo,
  UiErrorAction,
  UiMessage,
  UiPart,
  UiToolCall,
  ViewState,
  WebviewToExtension,
} from './protocol';

const MODE_STATE_KEY = 'localhostAI.chat.mode';
const MAX_TOOL_OUTPUT_IN_UI = 4000;

export const PANEL_SLASH_COMMANDS: SlashCommandInfo[] = [
  { name: 'explain', description: 'Explain the selected code or active file' },
  { name: 'fix', description: 'Fix problems in the selected code (uses editor diagnostics)' },
  { name: 'refactor', description: 'Refactor the selected code' },
  { name: 'docstring', description: 'Add documentation comments' },
  { name: 'tests', description: 'Generate unit tests' },
  { name: 'new', description: 'Create a new file from a description' },
  { name: 'commit', description: 'Write a commit message for staged changes' },
  { name: 'prompt', description: 'Run a custom prompt: /prompt <name> [input]' },
  { name: 'clear', description: 'Start a new chat' },
];
const KNOWN_COMMANDS = new Set(PANEL_SLASH_COMMANDS.map((c) => c.name));

interface Attachment {
  chip: ContextChip;
  snippet: () => Promise<ContextSnippet | undefined>;
  /** For image chips: the full image as a data URL. */
  image?: string;
}

interface PendingApproval {
  resolve: (approved: boolean) => void;
  file?: ApprovalRequest['file'];
  title: string;
  diffHandle?: FileDiffHandle;
}

/**
 * Shared state for all chat views: conversation storage, editor tracking, and the sessions.
 */
export class ChatEngine implements vscode.Disposable {
  public readonly store: ConversationStore;
  public readonly checkpoints: CheckpointStore;
  public readonly codebase: CodebaseIndexManager;
  public readonly mcp: McpManager;
  private readonly sessions = new Set<ChatSession>();
  private readonly disposables: vscode.Disposable[] = [];
  private lastEditor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
  private editorContextTimer: NodeJS.Timeout | undefined;

  constructor(public readonly services: ExtensionServices) {
    this.store = new ConversationStore(services.context.workspaceState);
    this.checkpoints = new CheckpointStore(services.context.storageUri, services.logger);
    this.codebase = new CodebaseIndexManager(services);
    this.mcp = new McpManager(services.logger, String(services.context.extension?.packageJSON?.version ?? '0.0.0'));
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor && isChatTarget(editor)) {
          this.lastEditor = editor;
        }
        this.scheduleEditorContext();
      }),
      vscode.window.onDidChangeTextEditorSelection((e) => {
        if (isChatTarget(e.textEditor)) {
          this.lastEditor = e.textEditor;
          this.scheduleEditorContext();
        }
      }),
      services.registry.onDidChangeActiveModel(() => this.broadcastState()),
      services.discovery.onDidChange(() => this.broadcastState()),
      services.modelInfo.onDidChange(() => this.broadcastState()),
      this.store.onDidChange(() => {
        for (const session of this.sessions) {
          session.postHistory();
        }
      })
    );
  }

  /** The editor chat actions apply to: the active one, or the last focused text editor. */
  public targetEditor(): vscode.TextEditor | undefined {
    const active = vscode.window.activeTextEditor;
    if (active && isChatTarget(active)) {
      return active;
    }
    if (this.lastEditor && vscode.window.visibleTextEditors.includes(this.lastEditor)) {
      return this.lastEditor;
    }
    return vscode.window.visibleTextEditors.find(isChatTarget);
  }

  public editorLabel(): string | undefined {
    const editor = this.targetEditor();
    if (!editor || isSensitiveFileName(editor.document.fileName)) {
      return undefined;
    }
    const rel = vscode.workspace.asRelativePath(editor.document.uri, false);
    if (editor.selection.isEmpty) {
      return rel;
    }
    return `${rel}:${editor.selection.start.line + 1}-${editor.selection.end.line + 1}`;
  }

  public getMode(): ChatMode {
    return this.services.context.workspaceState.get<ChatMode>(MODE_STATE_KEY, 'ask');
  }

  public async setMode(mode: ChatMode): Promise<void> {
    await this.services.context.workspaceState.update(MODE_STATE_KEY, mode);
  }

  public createSession(webview: vscode.Webview, isEditorTab: boolean, conversationId?: string): ChatSession {
    const session = new ChatSession(this, webview, isEditorTab, conversationId);
    this.sessions.add(session);
    return session;
  }

  public removeSession(session: ChatSession): void {
    this.sessions.delete(session);
  }

  /**
   * Semantic search for the agent's codebase_search tool. Undefined when the folder has no
   * index (the tool is only offered when one exists).
   */
  public async searchCodebase(
    folder: vscode.WorkspaceFolder,
    query: string,
    signal: AbortSignal
  ): Promise<string | undefined> {
    const index = this.codebase.get(folder);
    if (!(await index.isAvailable())) {
      return undefined;
    }
    try {
      return CodebaseIndexManager.format(await index.search(query, signal));
    } catch (err) {
      this.services.logger.error('Codebase search failed', err);
      return undefined;
    }
  }

  public dispose(): void {
    for (const session of this.sessions) {
      session.dispose();
    }
    this.disposables.forEach((d) => d.dispose());
    this.store.dispose();
    this.codebase.dispose();
    this.mcp.dispose();
  }

  private broadcastState(): void {
    for (const session of this.sessions) {
      session.postState();
    }
  }

  private scheduleEditorContext(): void {
    if (this.editorContextTimer) {
      clearTimeout(this.editorContextTimer);
    }
    this.editorContextTimer = setTimeout(() => {
      const label = this.editorLabel();
      for (const session of this.sessions) {
        session.post({ type: 'editorContext', label });
      }
    }, 150);
  }
}

/**
 * One chat view (sidebar or editor tab) bound to a conversation.
 */
export class ChatSession implements vscode.Disposable {
  private conversation: Conversation;
  private attachments: Attachment[] = [];
  private includeActiveEditor = true;
  private busy = false;
  private abort: AbortController | undefined;
  private readonly approvals = new Map<string, PendingApproval>();
  private readonly subscription: vscode.Disposable;
  private readonly onDidChangeConversationEmitter = new vscode.EventEmitter<string>();
  /** Fires with the conversation id when the view switches conversations (for panel restore). */
  public readonly onDidChangeConversation = this.onDidChangeConversationEmitter.event;

  constructor(
    private readonly engine: ChatEngine,
    private readonly webview: vscode.Webview,
    private readonly isEditorTab: boolean,
    conversationId?: string
  ) {
    this.conversation =
      (conversationId && engine.store.get(conversationId)) || engine.store.create(engine.getMode());
    this.subscription = webview.onDidReceiveMessage((msg: WebviewToExtension) => {
      void this.handle(msg).catch((err) => engine.services.logger.error('Chat view message failed', err));
    });
  }

  public get conversationId(): string {
    return this.conversation.id;
  }

  public post(message: ExtensionToWebview): void {
    void this.webview.postMessage(message);
  }

  public postState(): void {
    this.post({ type: 'state', state: this.buildState() });
  }

  public postHistory(): void {
    // History list changes are rare; a full state refresh keeps things simple.
    if (!this.busy) {
      this.postState();
    }
  }

  public newChat(): void {
    if (this.busy) {
      this.stop();
    }
    this.conversation = this.engine.store.create(this.engine.getMode());
    this.attachments = [];
    this.onDidChangeConversationEmitter.fire(this.conversation.id);
    this.postState();
    this.post({ type: 'focusInput' });
  }

  public prefill(text: string): void {
    this.post({ type: 'prefill', text });
  }

  /** Adds the current editor selection (or file) as a context chip. */
  public attachSelection(): void {
    const editor = this.engine.targetEditor();
    if (!editor) {
      void vscode.window.showInformationMessage(vscode.l10n.t('Open a file in the editor first.'));
      return;
    }
    const doc = editor.document;
    const rel = vscode.workspace.asRelativePath(doc.uri, false);
    if (editor.selection.isEmpty) {
      this.attachFile(doc.uri);
      return;
    }
    const text = doc.getText(editor.selection);
    const lines = `${editor.selection.start.line + 1}-${editor.selection.end.line + 1}`;
    const label = `${rel.split('/').pop()}:${lines}`;
    this.addAttachment({
      chip: { id: newId('chip'), kind: 'selection', label, detail: `${rel}:${lines}` },
      snippet: async () => ({
        label: `Attached selection (${rel}:${lines}, ${doc.languageId})`,
        content: `\`\`\`${doc.languageId}\n${text}\n\`\`\``,
        priority: 1,
      }),
    });
  }

  public dispose(): void {
    this.stop();
    this.subscription.dispose();
    this.onDidChangeConversationEmitter.dispose();
    this.engine.removeSession(this);
  }

  // -------------------------------------------------------------------------------------------
  // Webview message handling

  private async handle(msg: WebviewToExtension): Promise<void> {
    switch (msg.type) {
      case 'ready':
        this.postState();
        if (this.engine.services.discovery.getStatuses().length === 0) {
          void this.engine.services.discovery.refreshServers();
        }
        return;
      case 'send':
        await this.send(msg.text);
        return;
      case 'stop':
        this.stop();
        return;
      case 'newChat':
        this.newChat();
        return;
      case 'openConversation': {
        const conversation = this.engine.store.get(msg.id);
        if (conversation && !this.busy) {
          this.conversation = conversation;
          this.onDidChangeConversationEmitter.fire(conversation.id);
          this.postState();
        }
        return;
      }
      case 'deleteConversation':
        for (const m of this.engine.store.get(msg.id)?.messages ?? []) {
          if (m.checkpoint) {
            await this.engine.checkpoints.delete(m.id);
          }
        }
        await this.engine.store.delete(msg.id);
        if (msg.id === this.conversation.id) {
          this.newChat();
        }
        return;
      case 'selectModel': {
        const model = this.engine.services.discovery
          .getAllModels()
          .find((m) => `${m.providerId}::${m.id}` === msg.key);
        if (model) {
          await this.engine.services.registry.setActiveModel(model);
        }
        return;
      }
      case 'setMode':
        await this.engine.setMode(msg.mode);
        this.conversation.mode = msg.mode;
        this.postState();
        return;
      case 'attachFile':
        await this.pickAndAttachFile();
        return;
      case 'attachSelection':
        this.attachSelection();
        return;
      case 'attachImage':
        this.attachImage(msg.dataUrl, msg.name, msg.thumb);
        return;
      case 'removeChip':
        this.attachments = this.attachments.filter((a) => a.chip.id !== msg.id);
        this.postState();
        return;
      case 'toggleActiveEditor':
        this.includeActiveEditor = msg.value;
        this.postState();
        return;
      case 'codeAction':
        await this.runCodeAction(msg.action, msg.code, msg.language);
        return;
      case 'toolDecision':
        this.decide(msg.toolCallId, msg.approved);
        return;
      case 'openToolDiff':
        await this.openToolDiff(msg.toolCallId);
        return;
      case 'retry':
        await this.retry();
        return;
      case 'modelAction': {
        const command = { pull: 'localhostAI.pullModel', load: 'localhostAI.loadModel', unload: 'localhostAI.unloadModel' }[msg.action];
        if (command) {
          void vscode.commands.executeCommand(command, msg.key);
        }
        return;
      }
      case 'refreshModels':
        await this.engine.services.discovery.refreshServers();
        return;
      case 'openSettings':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'localhostAI');
        return;
      case 'openInEditor':
        await vscode.commands.executeCommand('localhostAI.openChatInEditor', this.conversation.id);
        return;
      case 'errorAction':
        await this.runErrorAction(msg.action);
        return;
      case 'editMessage':
        this.editMessage(msg.messageId);
        return;
      case 'revertCheckpoint':
        await this.revertCheckpoint(msg.messageId);
        return;
      case 'mentionQuery':
        this.post({ type: 'mentionResults', requestId: msg.requestId, items: await this.mentionItems(msg.query) });
        return;
      case 'addMention':
        await this.addMention(msg.item);
        return;
      case 'exportChat':
        await this.exportChat();
        return;
    }
  }

  private buildState(): ViewState {
    const { discovery, registry, modelInfo } = this.engine.services;
    const active = registry.getActiveModel();
    const mode = this.engine.getMode();
    const statuses = discovery.getStatuses();
    const servers: ViewState['servers'] =
      statuses.length === 0
        ? 'checking'
        : statuses.some((st) => st.state === 'online' && st.models.length > 0)
          ? 'online'
          : 'offline';
    const activeCaps = active ? modelInfo.getCapabilities(active.providerId, active.modelId) : undefined;
    const imageCount = this.attachments.filter((a) => a.image).length;
    return {
      conversationId: this.conversation.id,
      title: this.conversation.title,
      messages: this.conversation.messages.map(toUiMessage),
      history: this.engine.store.list(),
      models: modelInfo.chatModels().map((m) => ({
        key: `${m.providerId}::${m.id}`,
        label: m.id,
        group: m.providerLabel,
        caps: {
          tools: m.caps.tools,
          vision: m.caps.vision,
          thinking: m.caps.thinking,
          loaded: m.caps.loaded,
          parameterSize: m.caps.parameterSize,
          quantization: m.caps.quantization,
          contextLength: m.caps.loadedContextLength ?? m.caps.maxContextLength,
        },
      })),
      activeModelKey: active ? `${active.providerId}::${active.modelId}` : undefined,
      mode,
      busy: this.busy,
      chips: this.attachments.map((a) => a.chip),
      includeActiveEditor: this.includeActiveEditor,
      activeEditorLabel: this.engine.editorLabel(),
      slashCommands: PANEL_SLASH_COMMANDS,
      isEditorTab: this.isEditorTab,
      servers,
      hiddenModelCount: modelInfo.hiddenEmbeddingCount(),
      modelNotice:
        active && activeCaps
          ? modelNoticeFor(mode, active.modelId, activeCaps, this.errorContext(mode), imageCount)
          : undefined,
      contextMeter: this.contextMeter(),
    };
  }

  /** How full the active model's context window is for the next request (header meter). */
  private contextMeter(): ViewState['contextMeter'] {
    const { registry, modelInfo } = this.engine.services;
    const active = registry.getActiveModel();
    if (!active) {
      return undefined;
    }
    const settings = getSettings();
    const params = resolveModelParameters(
      active.providerId,
      active.modelId,
      settings,
      modelInfo.getDetectedContextLength(active.providerId, active.modelId)
    );
    return contextMeter(
      this.conversation.messages.map((m) => ({
        role: m.role,
        text: m.role === 'user' ? (m.llm[0]?.content ?? partsText(m.parts)) : partsText(m.parts),
        imageCount: m.llm[0]?.images?.length,
        pending: m.pending,
        usage: m.usage,
      })),
      estimateTokens(params.systemPrompt),
      params.contextLength
    );
  }

  /** Model suggestions used by error cards and notices. */
  private errorContext(mode: ChatMode): ErrorContext {
    const { modelInfo, registry } = this.engine.services;
    const active = registry.getActiveModel();
    const activeKey = active ? `${active.providerId}:${active.modelId}` : undefined;
    const toSuggestion = (m: { providerId: string; id: string }): { key: string; label: string } => ({
      key: `${m.providerId}::${m.id}`,
      label: m.id,
    });
    const chat = modelInfo
      .chatModels()
      .filter((m) => `${m.providerId}:${m.id}` !== activeKey)
      .sort((a, b) => Number(Boolean(b.caps.loaded)) - Number(Boolean(a.caps.loaded)));
    // In Agent mode, prefer vision models that can also use tools.
    const vision = chat
      .filter((m) => m.caps.vision)
      .sort((a, b) => (mode === 'agent' ? Number(b.caps.tools === 'native') - Number(a.caps.tools === 'native') : 0));
    return {
      mode,
      modelLabel: active?.modelId,
      toolModels: modelInfo.toolModelSuggestions(activeKey).map(toSuggestion),
      chatModels: chat.map(toSuggestion),
      visionModels: vision.map(toSuggestion),
    };
  }

  // -------------------------------------------------------------------------------------------
  // Sending

  /** True from the moment a send starts, before any await, so a double Enter sends once. */
  private sending = false;

  private async send(rawText: string): Promise<void> {
    if (this.sending || this.busy) {
      return;
    }
    this.sending = true;
    try {
      await this.sendNow(rawText);
    } finally {
      this.sending = false;
    }
  }

  private async sendNow(rawText: string): Promise<void> {
    const text = rawText.trim();
    if (!text) {
      return;
    }

    const slash = text.match(/^\/(\w+)\s*([\s\S]*)$/);
    const command = slash && KNOWN_COMMANDS.has(slash[1].toLowerCase()) ? slash[1].toLowerCase() : undefined;
    const rest = slash ? slash[2] : text;

    if (command === 'clear') {
      this.newChat();
      return;
    }

    const editor = this.engine.targetEditor();
    let promptText = text;
    if (command === 'prompt') {
      const { first, rest: input } = splitFirstWord(rest);
      const custom = first ? findCustomPrompt(first) : undefined;
      if (!custom) {
        const names = getSettings().customPrompts.map((p) => `\`${p.name}\``);
        this.pushLocalExchange(
          text,
          names.length > 0
            ? `Unknown prompt \`${first}\`. Available: ${names.join(', ')}.`
            : 'No custom prompts are defined. Add them in the `localhostAI.customPrompts` setting.'
        );
        return;
      }
      const rendered = await renderCustomPrompt(custom, editor, input);
      if (rendered === undefined) {
        return;
      }
      promptText = rendered;
    } else if (command && command !== 'commit') {
      promptText = formatSlashCommandPrompt(command, rest, editor?.document.languageId);
    }
    const codebaseQuery = extractCodebaseQuery(promptText);
    if (codebaseQuery) {
      promptText = codebaseQuery;
    }

    const resolved = await resolveActiveModel(this.engine.services, { interactive: false });
    const mode = this.engine.getMode();
    const chips = this.attachments.map((a) => a.chip);
    const images = this.attachments.flatMap((a) => (a.image ? [a.image] : []));
    const userMessage: StoredMessage = {
      id: newId('m'),
      role: 'user',
      parts: [{ kind: 'text', text }],
      chips: chips.length > 0 ? chips : undefined,
      mode,
      llm: [{ role: 'user', content: promptText, images: images.length > 0 ? images : undefined }],
    };
    const assistant: StoredMessage = {
      id: newId('m'),
      role: 'assistant',
      parts: [],
      mode,
      model: resolved?.model.modelId,
      pending: true,
      llm: [],
    };

    if (this.conversation.messages.length === 0) {
      this.conversation.title = text.replace(/\s+/g, ' ').slice(0, 60);
    }
    this.conversation.messages.push(userMessage, assistant);
    this.post({ type: 'message', message: toUiMessage(userMessage) });
    this.post({ type: 'message', message: toUiMessage(assistant) });

    if (!resolved) {
      assistant.pending = false;
      assistant.error = noModelError();
      this.post({ type: 'message', message: toUiMessage(assistant) });
      await this.engine.store.save(this.conversation);
      return;
    }

    // Preflight: don't send requests the model is known to reject.
    const caps = this.engine.services.modelInfo.getCapabilities(resolved.model.providerId, resolved.model.modelId);
    const preflight = !caps.chat
      ? notAChatModelError(this.errorContext(mode))
      : images.length > 0 && !caps.vision
        ? visionUnsupportedError(this.errorContext(mode))
        : mode === 'agent' && command !== 'commit' && caps.tools === 'none'
          ? toolsUnsupportedError(this.errorContext(mode))
          : undefined;
    if (preflight) {
      assistant.pending = false;
      assistant.error = preflight;
      this.post({ type: 'message', message: toUiMessage(assistant) });
      await this.engine.store.save(this.conversation);
      return;
    }

    const snippets = await this.collectSnippets(editor, command === 'fix');
    this.attachments = [];

    this.setBusy(true);
    const controller = new AbortController();
    this.abort = controller;
    try {
      // Inside the try so Stop cancels a long first-time index build.
      if (codebaseQuery) {
        const found = await this.codebaseSnippet(assistant, codebaseQuery, editor, controller.signal);
        if (found) {
          snippets.push(found);
        }
      }
      if (command === 'commit') {
        await this.runCommit(assistant, resolved, controller.signal);
      } else if (mode === 'agent') {
        await this.runAgent(userMessage, assistant, resolved, snippets, editor, controller.signal);
      } else {
        await this.runAsk(userMessage, assistant, resolved, snippets, controller.signal);
      }
    } catch (err) {
      if (err instanceof LocalHostAiError && err.code === 'ABORTED') {
        appendText(assistant, '\n\n_Stopped._');
      } else {
        this.engine.services.logger.error('Chat request failed', err);
        this.learnFromError(err, resolved);
        assistant.error = presentError(err, this.errorContext(mode));
      }
    } finally {
      // The server may have just loaded the model: refresh its real context size and state.
      void this.engine.services.modelInfo
        .refreshEndpoint(resolved.endpoint, [resolved.model.modelId])
        .catch(() => undefined);
      assistant.pending = false;
      this.abort = undefined;
      this.rejectAllApprovals();
      this.post({ type: 'message', message: toUiMessage(assistant) });
      this.setBusy(false);
      await this.engine.store.save(this.conversation);
    }
  }

  private async runAsk(
    user: StoredMessage,
    assistant: StoredMessage,
    resolved: ResolvedModel,
    snippets: ContextSnippet[],
    signal: AbortSignal
  ): Promise<void> {
    const history = this.plainHistory(user);
    const messages = assemblePromptMessages({
      systemPrompt: resolved.params.systemPrompt,
      userPrompt: user.llm[0].content,
      history,
      contextSnippets: snippets,
      contextLength: resolved.params.contextLength,
      maxResponseTokens: resolved.params.maxResponseTokens,
    });
    const images = user.llm[0].images;
    if (images && messages.length > 0 && messages[messages.length - 1].role === 'user') {
      messages[messages.length - 1] = { ...messages[messages.length - 1], images };
    }

    const client = new OpenAiCompatibleClient(resolved.endpoint, this.engine.services.logger);
    const result = await client.streamChat(
      {
        model: resolved.model.modelId,
        messages,
        temperature: resolved.params.temperature,
        maxTokens: resolved.params.maxResponseTokens,
        signal,
        timeoutMs: resolved.settings.requestTimeoutMs,
      },
      { onToken: (token) => this.streamText(assistant, token) }
    );
    assistant.llm = [{ role: 'assistant', content: result.content }];
    assistant.usage = result.usage;
    if (result.truncated) {
      this.streamText(assistant, TRUNCATION_NOTE);
    }
  }

  private async runAgent(
    user: StoredMessage,
    assistant: StoredMessage,
    resolved: ResolvedModel,
    snippets: ContextSnippet[],
    editor: vscode.TextEditor | undefined,
    signal: AbortSignal
  ): Promise<void> {
    const folder = (editor && vscode.workspace.getWorkspaceFolder(editor.document.uri)) ?? vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      throw new LocalHostAiError('NO_WORKSPACE', 'Agent mode needs an open folder. Open a folder or workspace, then try again.');
    }
    // Snapshot every file this turn changes, so the whole turn can be undone.
    const recorder = this.engine.checkpoints.begin(assistant.id, folder.uri);
    try {
      await this.runAgentTurn(user, assistant, resolved, snippets, editor, folder, recorder, signal);
    } finally {
      await recorder.finish();
      const files = recorder.paths();
      if (files.length > 0) {
        assistant.checkpoint = { files };
      }
    }
  }

  private async runAgentTurn(
    user: StoredMessage,
    assistant: StoredMessage,
    resolved: ResolvedModel,
    snippets: ContextSnippet[],
    editor: vscode.TextEditor | undefined,
    folder: vscode.WorkspaceFolder,
    recorder: TurnRecorder,
    signal: AbortSignal
  ): Promise<void> {
    const settings = getAgentSettings();
    const params = resolved.params;
    const maxTokens = Math.max(params.maxResponseTokens, Math.min(4096, Math.floor(params.contextLength / 4)));
    const budget = Math.max(1024, params.contextLength - maxTokens);

    const system = buildAgentSystemPrompt({
      basePrompt: params.systemPrompt,
      workspaceName: folder.name,
      autoApproveEdits: settings.autoApproveEdits,
      autoApproveCommands: settings.autoApproveCommands,
      platform: process.platform,
      shell: vscode.env.shell || 'default shell',
      activeFile:
        editor && vscode.workspace.getWorkspaceFolder(editor.document.uri) === folder
          ? toWorkspaceRelative(folder.uri.fsPath, editor.document.uri.fsPath)
          : undefined,
    });

    const contextBlock = snippets.length
      ? trimTextToTokens(
          snippets.map((s) => `### ${s.label}\n${s.content}`).join('\n\n'),
          Math.floor(budget * 0.35)
        ) + '\n\n### Request\n'
      : '';
    const userTurn: ChatMessage = { role: 'user', content: contextBlock + user.llm[0].content, images: user.llm[0].images };

    const history = this.replayHistory(user);
    const base: ChatMessage[] = [{ role: 'system', content: system }, ...history, userTurn];
    const currentUserIndex = base.length - 1;
    const turn: ChatMessage[] = [];
    const client = new OpenAiCompatibleClient(resolved.endpoint, this.engine.services.logger);

    const agentTools = [
      ...AGENT_TOOLS,
      ...((await this.engine.codebase.get(folder).isAvailable()) ? [CODEBASE_SEARCH_TOOL] : []),
      ...(await this.engine.mcp.agentTools()),
    ];
    let finished = false;
    for (let step = 0; step < settings.maxSteps; step++) {
      const messages = fitAgentMessages([...base, ...turn], currentUserIndex, budget);
      const textPart: { kind: 'text'; text: string } = { kind: 'text', text: '' };
      let partAdded = false;

      const result = await client.streamChat(
        {
          model: resolved.model.modelId,
          messages,
          temperature: params.temperature,
          maxTokens,
          tools: agentTools,
          signal,
          timeoutMs: resolved.settings.requestTimeoutMs,
        },
        {
          onToken: (token) => {
            if (!partAdded) {
              assistant.parts.push(textPart);
              partAdded = true;
            }
            textPart.text += token;
            this.post({ type: 'delta', messageId: assistant.id, text: token });
          },
        }
      );

      // Text-encoded tool calls are stripped from the content; resync the displayed text.
      if (partAdded && textPart.text !== result.content) {
        textPart.text = result.content;
        if (!textPart.text.trim()) {
          assistant.parts.splice(assistant.parts.indexOf(textPart), 1);
        }
        this.post({ type: 'message', message: toUiMessage(assistant) });
      }

      assistant.usage = result.usage ?? assistant.usage;
      turn.push({
        role: 'assistant',
        content: result.content,
        tool_calls: result.toolCalls.length > 0 ? result.toolCalls : undefined,
      });
      if (result.toolCalls.length === 0) {
        if (result.truncated) {
          this.streamText(assistant, TRUNCATION_NOTE);
        }
        finished = true;
        break;
      }

      for (const call of result.toolCalls) {
        if (signal.aborted) {
          throw new LocalHostAiError('ABORTED', 'Request was cancelled.');
        }
        const tool: UiToolCall = {
          id: newId('t'),
          name: call.function.name,
          title: this.engine.mcp.describe(call.function.name) ?? describeToolCall(call.function.name, call.function.arguments),
          status: 'running',
        };
        const part: UiPart = { kind: 'tool', tool };
        assistant.parts.push(part);
        this.post({ type: 'message', message: toUiMessage(assistant) });

        const outcome = await runAgentTool(call.function.name, call.function.arguments, {
          root: folder.uri,
          signal,
          settings,
          approve: (request) => this.requestApproval(assistant, tool, request),
          beforeChange: (uri) => recorder.capture(uri),
          searchCodebase: (query, s) => this.engine.searchCodebase(folder, query, s),
          callExternalTool: (name, rawArgs) =>
            this.engine.mcp.call(name, rawArgs, {
              signal,
              approve: (request) => this.requestApproval(assistant, tool, request),
              timeoutMs: settings.commandTimeoutMs,
            }),
        });

        tool.status = outcome.isError
          ? outcome.summary === 'Rejected' || outcome.summary === 'Declined'
            ? 'rejected'
            : 'error'
          : 'done';
        tool.summary = outcome.summary;
        tool.output =
          outcome.output.length > MAX_TOOL_OUTPUT_IN_UI
            ? `${outcome.output.slice(0, MAX_TOOL_OUTPUT_IN_UI)}\n…`
            : outcome.output;
        tool.canOpenDiff = false;
        this.post({ type: 'message', message: toUiMessage(assistant) });
        turn.push({ role: 'tool', tool_call_id: call.id, content: outcome.output });
      }
    }

    if (!finished) {
      appendText(
        assistant,
        `\n\n_Stopped after ${settings.maxSteps} steps (localhostAI.agent.maxSteps). Send "continue" to keep going._`
      );
    }
    assistant.llm = turn;
  }

  private async runCommit(assistant: StoredMessage, resolved: ResolvedModel, signal: AbortSignal): Promise<void> {
    const api = await getGitApi();
    const repo = api ? await pickRepository(api) : undefined;
    if (!repo) {
      appendText(assistant, 'No Git repository found in this workspace.');
      return;
    }
    this.streamText(assistant, '```text\n');
    const result = await generateCommitMessage(repo, resolved, this.engine.services.logger, {
      signal,
      onToken: (token) => this.streamText(assistant, token),
    });
    this.streamText(assistant, '\n```\n');
    if (!result) {
      setText(assistant, 'There are no changes to describe.');
      return;
    }
    repo.inputBox.value = result.message;
    setText(
      assistant,
      '```text\n' +
        result.message +
        '\n```\n\nI put this message in the Source Control commit box' +
        (result.staged ? '.' : ' (nothing was staged, so it describes all changes).')
    );
    assistant.llm = [{ role: 'assistant', content: result.message }];
  }

  private async retry(): Promise<void> {
    if (this.busy) {
      return;
    }
    const messages = this.conversation.messages;
    let lastUser = messages.length - 1;
    while (lastUser >= 0 && messages[lastUser].role !== 'user') {
      lastUser--;
    }
    if (lastUser < 0) {
      return;
    }
    const text = messages[lastUser].parts.map((p) => (p.kind === 'text' ? p.text : '')).join('');
    this.restoreImageAttachments(messages[lastUser]);
    messages.splice(lastUser);
    this.postState();
    await this.send(text);
  }

  private learnFromError(err: unknown, resolved: ResolvedModel): void {
    if (!(err instanceof LocalHostAiError)) {
      return;
    }
    const { modelInfo } = this.engine.services;
    if (err.code === 'TOOLS_UNSUPPORTED') {
      modelInfo.learn(resolved.model.providerId, resolved.model.modelId, { tools: 'none' });
    } else if (err.code === 'NOT_A_CHAT_MODEL') {
      modelInfo.learn(resolved.model.providerId, resolved.model.modelId, { chat: false, tools: 'none' });
    }
  }

  private async runErrorAction(action: UiErrorAction): Promise<void> {
    const { discovery, registry } = this.engine.services;
    switch (action.kind) {
      case 'retry':
        await this.retry();
        return;
      case 'switchModelRetry': {
        const model = discovery.getAllModels().find((m) => `${m.providerId}::${m.id}` === action.modelKey);
        if (!model) {
          return;
        }
        await registry.setActiveModel(model);
        if (this.lastAssistantFailed()) {
          await this.retry();
        }
        return;
      }
      case 'askMode':
        await this.engine.setMode('ask');
        this.conversation.mode = 'ask';
        this.postState();
        if (this.lastAssistantFailed()) {
          await this.retry();
        }
        return;
      case 'selectModel':
        await vscode.commands.executeCommand('localhostAI.selectModel');
        return;
      case 'checkServers':
        await discovery.refreshServers();
        this.postState();
        return;
      case 'openSettings':
        await vscode.commands.executeCommand('workbench.action.openSettings', action.query ?? 'localhostAI');
        return;
      case 'showLog':
        this.engine.services.logger.show();
        return;
      case 'newChat':
        this.newChat();
        return;
    }
  }

  private lastAssistantFailed(): boolean {
    const last = this.conversation.messages[this.conversation.messages.length - 1];
    return Boolean(last && last.role === 'assistant' && last.error);
  }

  /** Removes a user message and everything after it, and puts its text back in the composer. */
  private editMessage(messageId: string): void {
    if (this.busy) {
      return;
    }
    const index = this.conversation.messages.findIndex((m) => m.id === messageId && m.role === 'user');
    if (index < 0) {
      return;
    }
    const text = partsText(this.conversation.messages[index].parts);
    this.restoreImageAttachments(this.conversation.messages[index]);
    this.conversation.messages.splice(index);
    void this.engine.store.save(this.conversation);
    this.postState();
    this.post({ type: 'prefill', text });
  }

  /** Restores the files an agent turn (and every later turn) changed. */
  private async revertCheckpoint(messageId: string): Promise<void> {
    if (this.busy) {
      return;
    }
    const messages = this.conversation.messages;
    const ids = planRevert(messages, messageId);
    if (ids.length === 0) {
      return;
    }
    const files = filesTouched(messages, ids);
    const later = ids.length > 1 ? ` and ${ids.length - 1} later agent turn(s)` : '';
    const list = files.slice(0, 12).join('\n') + (files.length > 12 ? `\n… and ${files.length - 12} more` : '');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t('Undo the changes from this agent turn{0}?', later),
      { modal: true, detail: `These files go back to how they were before:\n${list}` },
      'Undo Changes'
    );
    if (choice !== 'Undo Changes') {
      return;
    }
    const failed: string[] = [];
    for (const id of ids) {
      const result = await this.engine.checkpoints.restore(id);
      failed.push(...result.failed);
      const message = messages.find((m) => m.id === id);
      if (message?.checkpoint) {
        message.checkpoint = { ...message.checkpoint, reverted: true };
      }
    }
    await this.engine.store.save(this.conversation);
    this.postState();
    if (failed.length > 0) {
      void vscode.window.showWarningMessage(vscode.l10n.t('LocalHost AI could not restore: {0}. See the log for details.', failed.join(', ')));
    } else {
      vscode.window.setStatusBarMessage(vscode.l10n.t('LocalHost AI: restored {0} file(s)', files.length), 4000);
    }
  }

  private async exportChat(): Promise<void> {
    if (this.conversation.messages.length === 0) {
      void vscode.window.showInformationMessage(vscode.l10n.t('This chat is empty.'));
      return;
    }
    const doc = await vscode.workspace.openTextDocument({
      language: 'markdown',
      content: conversationToMarkdown(this.conversation),
    });
    await vscode.window.showTextDocument(doc, { preview: false });
  }

  public stop(): void {
    this.abort?.abort();
    this.rejectAllApprovals();
  }

  // -------------------------------------------------------------------------------------------
  // Approvals

  private requestApproval(
    assistant: StoredMessage,
    tool: UiToolCall,
    request: ApprovalRequest
  ): Promise<boolean> {
    if (this.abort?.signal.aborted) {
      return Promise.resolve(false);
    }
    tool.status = 'awaiting-approval';
    tool.diff = request.diff;
    tool.command = request.command;
    tool.detail = request.summary;
    tool.canOpenDiff = Boolean(request.file);
    this.post({ type: 'message', message: toUiMessage(assistant) });

    return new Promise<boolean>((resolve) => {
      this.approvals.set(tool.id, {
        resolve: (approved) => {
          tool.status = 'running';
          tool.canOpenDiff = false;
          this.post({ type: 'message', message: toUiMessage(assistant) });
          resolve(approved);
        },
        file: request.file,
        title: tool.title,
      });
    });
  }

  private decide(toolCallId: string, approved: boolean): void {
    const pending = this.approvals.get(toolCallId);
    if (!pending) {
      return;
    }
    this.approvals.delete(toolCallId);
    void pending.diffHandle?.close();
    pending.resolve(approved);
  }

  private async openToolDiff(toolCallId: string): Promise<void> {
    const pending = this.approvals.get(toolCallId);
    if (!pending?.file) {
      return;
    }
    await pending.diffHandle?.close();
    const { uri, exists, proposed } = pending.file;
    const handle = await openProposedFileDiff(uri, exists, proposed, `${pending.title} (proposed by agent)`);
    pending.diffHandle = handle;
    void handle.decision.then((decision) => this.decide(toolCallId, decision === 'apply'));
  }

  private rejectAllApprovals(): void {
    for (const id of [...this.approvals.keys()]) {
      this.decide(id, false);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Context and history

  private async collectSnippets(editor: vscode.TextEditor | undefined, includeDiagnostics: boolean): Promise<ContextSnippet[]> {
    const snippets: ContextSnippet[] = [];
    for (const attachment of this.attachments) {
      const snippet = await attachment.snippet();
      if (snippet) {
        snippets.push(snippet);
      }
    }
    if (this.includeActiveEditor && editor) {
      snippets.push(
        ...collectEditorContext({ editor, includeOpenFiles: false, includeDiagnostics }).snippets
      );
    }
    return snippets;
  }

  /**
   * Runs the @codebase search for a message, shown as a tool card. Builds the index on first use.
   * Returns undefined (with a note in the card) when search is not possible.
   */
  private async codebaseSnippet(
    assistant: StoredMessage,
    query: string,
    editor: vscode.TextEditor | undefined,
    signal: AbortSignal
  ): Promise<ContextSnippet | undefined> {
    const folder = (editor && vscode.workspace.getWorkspaceFolder(editor.document.uri)) ?? vscode.workspace.workspaceFolders?.[0];
    const tool: UiToolCall = { id: newId('t'), name: 'codebase_search', title: `Search codebase for "${truncateTitle(query)}"`, status: 'running' };
    assistant.parts.push({ kind: 'tool', tool });
    this.post({ type: 'message', message: toUiMessage(assistant) });
    const finish = (status: UiToolCall['status'], summary: string, output?: string): void => {
      tool.status = status;
      tool.summary = summary;
      tool.output = output;
      this.post({ type: 'message', message: toUiMessage(assistant) });
    };
    if (!folder) {
      finish('error', 'No folder open');
      return undefined;
    }
    const index = this.engine.codebase.get(folder);
    try {
      if (!(await index.isAvailable())) {
        tool.summary = 'Indexing the workspace (first time)…';
        this.post({ type: 'message', message: toUiMessage(assistant) });
      }
      const hits = await index.search(query, signal);
      if (hits.length === 0) {
        finish('done', 'Nothing relevant found');
        return undefined;
      }
      finish('done', `${hits.length} result(s)`, hits.map((h) => `${h.path}:${h.startLine}-${h.endLine}`).join('\n'));
      return {
        label: 'Relevant code from the workspace (@codebase search)',
        content: CodebaseIndexManager.format(hits),
        priority: 2,
      };
    } catch (err) {
      if (signal.aborted) {
        finish('rejected', 'Cancelled');
        throw new LocalHostAiError('ABORTED', 'Request was cancelled.');
      }
      finish('error', err instanceof Error ? err.message : String(err));
      return undefined;
    }
  }

  /** History as plain user/assistant text, for Ask mode. */
  private plainHistory(current: StoredMessage): ChatMessage[] {
    const history: ChatMessage[] = [];
    for (const message of this.conversation.messages) {
      if (message === current) {
        break;
      }
      if (message.role === 'user') {
        history.push({
          role: 'user',
          content: message.llm[0]?.content ?? partsText(message.parts),
          images: message.llm[0]?.images,
        });
      } else {
        const text = stripThinking(partsText(message.parts)).trim();
        if (text) {
          history.push({ role: 'assistant', content: text });
        }
      }
    }
    return history;
  }

  /** History with tool calls preserved, for Agent mode. */
  private replayHistory(current: StoredMessage): ChatMessage[] {
    const history: ChatMessage[] = [];
    for (const message of this.conversation.messages) {
      if (message === current) {
        break;
      }
      if (message.role === 'user') {
        history.push(...message.llm);
      } else if (message.llm.length > 0) {
        history.push(
          ...message.llm.map((m) => (m.role === 'assistant' ? { ...m, content: stripThinking(m.content) } : m))
        );
      } else {
        const text = partsText(message.parts).trim();
        history.push({ role: 'assistant', content: text || '(no response)' });
      }
    }
    // A dangling tool call without results would make some servers reject the request.
    return dropUnansweredToolCalls(history);
  }

  // -------------------------------------------------------------------------------------------
  // Attachments and code actions

  private async pickAndAttachFile(): Promise<void> {
    const uris = await vscode.workspace.findFiles('**/*', '**/{node_modules,.git,dist,out,build}/**', 5000);
    const items = uris
      .filter((u) => !isSensitiveFileName(u.fsPath))
      .map((uri) => {
        const rel = vscode.workspace.asRelativePath(uri, false);
        return { label: rel.split('/').pop() ?? rel, description: rel, uri };
      })
      .sort((a, b) => a.description.localeCompare(b.description));
    const picked = await vscode.window.showQuickPick(items, {
      title: vscode.l10n.t('LocalHost AI: Attach files to chat'),
      placeHolder: vscode.l10n.t('Search workspace files'),
      matchOnDescription: true,
      canPickMany: true,
    });
    for (const item of picked ?? []) {
      this.attachFile(item.uri);
    }
  }

  private attachFile(uri: vscode.Uri): void {
    const rel = vscode.workspace.asRelativePath(uri, false);
    const mime = imageMimeForPath(uri.path);
    if (mime) {
      void this.attachImageFile(uri, rel, mime);
      return;
    }
    if (this.attachments.some((a) => a.chip.kind === 'file' && a.chip.detail === rel)) {
      return;
    }
    this.addAttachment({
      chip: { id: newId('chip'), kind: 'file', label: rel.split('/').pop() ?? rel, detail: rel },
      snippet: async () => {
        try {
          const doc = await vscode.workspace.openTextDocument(uri);
          return {
            label: `Attached file (${rel}, ${doc.languageId})`,
            content: `\`\`\`${doc.languageId}\n${doc.getText()}\n\`\`\``,
            priority: 1,
          };
        } catch {
          return undefined;
        }
      },
    });
  }

  private async attachImageFile(uri: vscode.Uri, rel: string, mime: string): Promise<void> {
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.size > MAX_IMAGE_BYTES) {
        void vscode.window.showWarningMessage(
          vscode.l10n.t('LocalHost AI: {0} is larger than {1} MB, so it was not attached.', rel, MAX_IMAGE_BYTES / 1048576)
        );
        return;
      }
      const data = await vscode.workspace.fs.readFile(uri);
      this.attachImage(toImageDataUrl(mime, data), rel.split('/').pop() ?? rel);
    } catch (err) {
      this.engine.services.logger.warn(`Could not attach image ${rel}: ${String(err)}`);
    }
  }

  /** Attaches a pasted, dropped or picked image for vision models. */
  private attachImage(dataUrl: string, name: string, thumb?: string): void {
    const checked = validateImageDataUrl(dataUrl);
    if ('error' in checked) {
      void vscode.window.showWarningMessage(vscode.l10n.t('LocalHost AI: {0}', checked.error));
      return;
    }
    if (this.attachments.filter((a) => a.image).length >= MAX_IMAGES_PER_MESSAGE) {
      void vscode.window.showWarningMessage(vscode.l10n.t('LocalHost AI: at most {0} images per message.', MAX_IMAGES_PER_MESSAGE));
      return;
    }
    // Only keep small previews (they are saved with the conversation); the webview makes them.
    const preview = thumb && thumb.length <= 24000 && 'mime' in validateImageDataUrl(thumb) ? thumb : undefined;
    this.addAttachment({
      chip: {
        id: newId('chip'),
        kind: 'image',
        label: name.slice(0, 60) || 'image',
        detail: `${checked.mime}, ${Math.max(1, Math.round(checked.bytes / 1024))} KB`,
        thumb: preview,
      },
      snippet: async () => undefined,
      image: dataUrl,
    });
  }

  /** Puts a message's images back in the composer (retry, edit, failed preflight). */
  private restoreImageAttachments(message: StoredMessage): void {
    const images = message.llm[0]?.images ?? [];
    const chips = (message.chips ?? []).filter((c) => c.kind === 'image');
    if (images.length === 0) {
      return;
    }
    const kept = this.attachments.filter((a) => !a.image);
    this.attachments = [
      ...kept,
      ...images.map((image, i) => ({
        chip: chips[i] ? { ...chips[i], id: newId('chip') } : { id: newId('chip'), kind: 'image' as const, label: 'image' },
        snippet: async () => undefined,
        image,
      })),
    ];
    this.postState();
  }

  private fileCache: { at: number; uris: vscode.Uri[] } | undefined;

  /** Items for the composer's @ menu: @codebase, matching files, and matching symbols. */
  private async mentionItems(query: string): Promise<MentionItem[]> {
    const q = query.trim();
    const items: MentionItem[] = [];
    if ('codebase'.startsWith(q.toLowerCase())) {
      items.push({
        kind: 'codebase',
        label: 'codebase',
        detail: 'Search the whole workspace by meaning',
        value: '',
        icon: 'search',
      });
    }
    if (!this.fileCache || Date.now() - this.fileCache.at > 30000) {
      const uris = await vscode.workspace.findFiles(
        '**/*',
        '**/{node_modules,.git,dist,out,build,.vscode-test,release,coverage}/**',
        5000
      );
      this.fileCache = { at: Date.now(), uris: uris.filter((u) => !isSensitiveFileName(u.fsPath)) };
    }
    const byPath = new Map(this.fileCache.uris.map((u) => [vscode.workspace.asRelativePath(u, false), u]));
    for (const path of rankMentionPaths([...byPath.keys()], q, q ? 8 : 5)) {
      const uri = byPath.get(path);
      if (uri) {
        items.push({ kind: 'file', label: path.split('/').pop() ?? path, detail: path, value: uri.toString(), icon: 'file' });
      }
    }
    if (q.length >= 2) {
      const symbols =
        (await vscode.commands
          .executeCommand<vscode.SymbolInformation[] | undefined>('vscode.executeWorkspaceSymbolProvider', q)
          .then(undefined, () => undefined)) ?? [];
      const wanted = new Set([
        vscode.SymbolKind.Class,
        vscode.SymbolKind.Function,
        vscode.SymbolKind.Method,
        vscode.SymbolKind.Interface,
        vscode.SymbolKind.Enum,
        vscode.SymbolKind.Struct,
        vscode.SymbolKind.Constructor,
        vscode.SymbolKind.TypeParameter,
      ]);
      for (const sym of symbols
        .filter((s) => wanted.has(s.kind) && vscode.workspace.getWorkspaceFolder(s.location.uri))
        .filter((s) => !/[\\/](node_modules|dist|out)[\\/]/.test(s.location.uri.fsPath))
        .slice(0, 8)) {
        const rel = vscode.workspace.asRelativePath(sym.location.uri, false);
        items.push({
          kind: 'symbol',
          label: sym.name,
          detail: `${vscode.SymbolKind[sym.kind].toLowerCase()} · ${rel}:${sym.location.range.start.line + 1}`,
          value: JSON.stringify({ uri: sym.location.uri.toString(), line: sym.location.range.start.line, name: sym.name }),
          icon: sym.kind === vscode.SymbolKind.Class ? 'symbol-class' : sym.kind === vscode.SymbolKind.Interface ? 'symbol-interface' : 'symbol-method',
        });
      }
    }
    return items;
  }

  private async addMention(item: MentionItem): Promise<void> {
    if (item.kind === 'file') {
      this.attachFile(vscode.Uri.parse(item.value));
      return;
    }
    if (item.kind !== 'symbol') {
      return;
    }
    let target: { uri: string; line: number; name: string };
    try {
      target = JSON.parse(item.value) as typeof target;
    } catch {
      return;
    }
    const uri = vscode.Uri.parse(target.uri);
    const rel = vscode.workspace.asRelativePath(uri, false);
    if (isSensitiveFileName(uri.fsPath)) {
      return;
    }
    this.addAttachment({
      chip: { id: newId('chip'), kind: 'symbol', label: target.name, detail: `${rel}:${target.line + 1}` },
      snippet: async () => {
        try {
          const doc = await vscode.workspace.openTextDocument(uri);
          const range = (await symbolRange(uri, target.line, target.name)) ??
            new vscode.Range(target.line, 0, Math.min(doc.lineCount - 1, target.line + 40), 0);
          const full = new vscode.Range(range.start.line, 0, range.end.line, doc.lineAt(range.end.line).text.length);
          return {
            label: `Symbol ${target.name} (${rel}:${full.start.line + 1}-${full.end.line + 1}, ${doc.languageId})`,
            content: fenceCode(doc.languageId, doc.getText(full)),
            priority: 1,
          };
        } catch {
          return undefined;
        }
      },
    });
  }

  private addAttachment(attachment: Attachment): void {
    this.attachments.push(attachment);
    this.postState();
    this.post({ type: 'focusInput' });
  }

  private async runCodeAction(action: CodeActionType, code: string, language?: string): Promise<void> {
    if (action === 'copy') {
      await vscode.env.clipboard.writeText(code);
      vscode.window.setStatusBarMessage(vscode.l10n.t('LocalHost AI: Copied code to clipboard'), 2000);
      return;
    }
    if (action === 'newFile') {
      const doc = await vscode.workspace.openTextDocument({ language: normalizeLanguage(language), content: code });
      await vscode.window.showTextDocument(doc, { preview: false });
      return;
    }

    const editor = this.engine.targetEditor();
    if (!editor) {
      void vscode.window.showInformationMessage(vscode.l10n.t('Open a file in the editor first.'));
      return;
    }
    if (action === 'insert') {
      await vscode.window.showTextDocument(editor.document, editor.viewColumn);
      await editor.edit((builder) => builder.replace(editor.selection, code));
      return;
    }
    // apply: replace the selection (or insert at the cursor) after a diff preview.
    await applyEditWithPreview({
      document: editor.document,
      range: new vscode.Range(editor.selection.start, editor.selection.end),
      newText: code,
      documentVersion: editor.document.version,
      originalText: editor.document.getText(editor.selection),
      title: editor.selection.isEmpty ? 'Insert chat code' : 'Apply chat code',
      preview: getSettings().previewEdits,
    });
  }

  // -------------------------------------------------------------------------------------------
  // Helpers

  private streamText(message: StoredMessage, token: string): void {
    const last = message.parts[message.parts.length - 1];
    if (last && last.kind === 'text') {
      last.text += token;
    } else {
      message.parts.push({ kind: 'text', text: token });
    }
    this.post({ type: 'delta', messageId: message.id, text: token });
  }

  private pushLocalExchange(userText: string, reply: string): void {
    const user: StoredMessage = { id: newId('m'), role: 'user', parts: [{ kind: 'text', text: userText }], llm: [] };
    const assistant: StoredMessage = { id: newId('m'), role: 'assistant', parts: [{ kind: 'text', text: reply }], llm: [] };
    this.conversation.messages.push(user, assistant);
    this.post({ type: 'message', message: toUiMessage(user) });
    this.post({ type: 'message', message: toUiMessage(assistant) });
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    this.post({ type: 'busy', busy, contextMeter: this.contextMeter() });
  }
}

const TRUNCATION_NOTE =
  '\n\n_The reply hit the response limit (localhostAI.maxResponseTokens) and is cut off. Send "continue" to get the rest._';

/** Full range of the symbol named `name` that starts on `line`, from the document symbol provider. */
async function symbolRange(uri: vscode.Uri, line: number, name: string): Promise<vscode.Range | undefined> {
  const symbols =
    (await vscode.commands
      .executeCommand<vscode.DocumentSymbol[] | undefined>('vscode.executeDocumentSymbolProvider', uri)
      .then(undefined, () => undefined)) ?? [];
  let best: vscode.Range | undefined;
  const visit = (list: readonly vscode.DocumentSymbol[]): void => {
    for (const s of list) {
      if (s.name === name && s.range.start.line <= line && s.range.end.line >= line) {
        if (!best || best.contains(s.range)) {
          best = s.range;
        }
      }
      visit(s.children ?? []);
    }
  };
  visit(symbols);
  return best;
}

function truncateTitle(text: string): string {
  return text.length > 50 ? `${text.slice(0, 47)}…` : text;
}

function isChatTarget(editor: vscode.TextEditor): boolean {
  const scheme = editor.document.uri.scheme;
  return scheme === 'file' || scheme === 'untitled';
}

function partsText(parts: readonly UiPart[]): string {
  return parts.map((p) => (p.kind === 'text' ? p.text : '')).join('');
}

function appendText(message: UiMessage, text: string): void {
  const last = message.parts[message.parts.length - 1];
  if (last && last.kind === 'text') {
    last.text += text;
  } else {
    message.parts.push({ kind: 'text', text });
  }
}

function setText(message: UiMessage, text: string): void {
  message.parts = [{ kind: 'text', text }];
}

function dropUnansweredToolCalls(messages: ChatMessage[]): ChatMessage[] {
  const answered = new Set(messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
  return messages.map((m) =>
    m.tool_calls && m.tool_calls.some((c) => !answered.has(c.id))
      ? { ...m, tool_calls: m.tool_calls.filter((c) => answered.has(c.id)) }
      : m
  ).map((m) => (m.tool_calls && m.tool_calls.length === 0 ? { role: m.role, content: m.content } : m));
}

/** Renders a conversation as Markdown for export. */
function conversationToMarkdown(conversation: Conversation): string {
  const lines: string[] = [`# ${conversation.title || 'LocalHost AI chat'}`, ''];
  for (const message of conversation.messages) {
    if (message.role === 'user') {
      lines.push('## You', '');
      if (message.chips?.length) {
        lines.push(`_Context: ${message.chips.map((c) => c.detail ?? c.label).join(', ')}_`, '');
      }
      lines.push(partsText(message.parts).trim(), '');
      continue;
    }
    lines.push(`## LocalHost AI${message.model ? ` (${message.model})` : ''}`, '');
    for (const part of message.parts) {
      if (part.kind === 'text') {
        const text = stripThinking(part.text).trim();
        if (text) {
          lines.push(text, '');
        }
      } else {
        lines.push(`> Tool: ${part.tool.title}${part.tool.summary ? ` (${part.tool.summary})` : ''}`, '');
      }
    }
    const error = normalizeStoredError(message.error);
    if (error) {
      lines.push(`> **Error:** ${error.title}. ${error.detail}`, '');
    }
  }
  return lines.join('\n');
}

const LANGUAGE_ALIASES: Record<string, string> = {
  ts: 'typescript', tsx: 'typescriptreact', js: 'javascript', jsx: 'javascriptreact', py: 'python',
  rb: 'ruby', rs: 'rust', sh: 'shellscript', bash: 'shellscript', shell: 'shellscript', ps1: 'powershell',
  cs: 'csharp', yml: 'yaml', md: 'markdown', kt: 'kotlin', 'c++': 'cpp',
};

function normalizeLanguage(tag: string | undefined): string {
  if (!tag) {
    return 'plaintext';
  }
  const lower = tag.toLowerCase();
  return LANGUAGE_ALIASES[lower] ?? lower;
}

