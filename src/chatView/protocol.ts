/**
 * Message protocol between the extension host and the chat webview.
 * Shared by both sides; must not import `vscode` (the webview bundle includes it).
 */

export type ChatMode = 'ask' | 'agent';

export interface ContextChip {
  id: string;
  kind: 'file' | 'selection' | 'symbol' | 'image';
  label: string;
  detail?: string;
  /** Small preview (data URL) for image chips. */
  thumb?: string;
}

export type ToolStatus = 'running' | 'awaiting-approval' | 'done' | 'error' | 'rejected';

export interface UiToolCall {
  id: string;
  name: string;
  title: string;
  status: ToolStatus;
  /** Short result line, e.g. "42 line(s)" or "exit code 0". */
  summary?: string;
  /** Tool output shown when the card is expanded (truncated). */
  output?: string;
  /** Unified diff for proposed edits. */
  diff?: string;
  /** Command line for run_command approvals. */
  command?: string;
  /** Whether "Open Diff" is available (pending edit approvals). */
  canOpenDiff?: boolean;
  /** Plain-text description for approvals without a diff (delete, rename). */
  detail?: string;
}

export type UiPart = { kind: 'text'; text: string } | { kind: 'tool'; tool: UiToolCall };

export interface UiMessage {
  id: string;
  role: 'user' | 'assistant';
  parts: UiPart[];
  chips?: ContextChip[];
  mode?: ChatMode;
  /** Model that produced an assistant message. */
  model?: string;
  /** Structured error card (older saved conversations store a plain string). */
  error?: UiError | string;
  /** True while an assistant message is still streaming. */
  pending?: boolean;
  /** Files an agent turn changed, which "Undo" restores. */
  checkpoint?: { files: string[]; reverted?: boolean };
  /** Tokens the server reported for the (last) request of an assistant turn. */
  usage?: { promptTokens: number; completionTokens: number };
}

export interface ConversationSummary {
  id: string;
  title: string;
  updatedAt: number;
}

/** What the UI shows about a model's abilities. */
export interface UiModelCaps {
  /** native | text | none | unknown (see provider/capabilities.ts). */
  tools: 'native' | 'text' | 'none' | 'unknown';
  vision: boolean;
  thinking: boolean;
  loaded?: boolean;
  parameterSize?: string;
  quantization?: string;
  contextLength?: number;
}

export interface ModelOption {
  key: string;
  label: string;
  group: string;
  caps?: UiModelCaps;
}

export type UiErrorActionKind =
  | 'retry'
  | 'switchModelRetry'
  | 'askMode'
  | 'selectModel'
  | 'checkServers'
  | 'openSettings'
  | 'showLog'
  | 'newChat';

export interface UiErrorAction {
  label: string;
  kind: UiErrorActionKind;
  /** For switchModelRetry. */
  modelKey?: string;
  /** Settings search query for openSettings. */
  query?: string;
  primary?: boolean;
}

export interface UiError {
  code: string;
  title: string;
  detail: string;
  /** Optional tip shown under the detail. */
  hint?: string;
  actions: UiErrorAction[];
}

/** Shown above the composer when the active model cannot run the current mode. */
export interface ModelNotice {
  severity: 'warning' | 'info';
  text: string;
  actions: UiErrorAction[];
}

export interface SlashCommandInfo {
  name: string;
  description: string;
}

export interface ViewState {
  conversationId: string;
  title: string;
  messages: UiMessage[];
  history: ConversationSummary[];
  models: ModelOption[];
  activeModelKey?: string;
  mode: ChatMode;
  busy: boolean;
  chips: ContextChip[];
  includeActiveEditor: boolean;
  activeEditorLabel?: string;
  slashCommands: SlashCommandInfo[];
  isEditorTab: boolean;
  /** Server state for the empty state: 'checking' before the first probe finishes. */
  servers: 'checking' | 'online' | 'offline';
  /** Embedding-only models hidden from the picker. */
  hiddenModelCount: number;
  modelNotice?: ModelNotice;
  /** How full the active model's context is; undefined for an empty chat. */
  contextMeter?: { used: number; limit: number; estimated: boolean };
}

/** An entry in the composer's @-mention menu. */
export interface MentionItem {
  kind: 'codebase' | 'file' | 'symbol';
  label: string;
  detail?: string;
  /** codebase: ''. file: URI string. symbol: JSON of { uri, line, name }. */
  value: string;
  /** Codicon name without the "codicon-" prefix. */
  icon?: string;
}

export type CodeActionType = 'copy' | 'insert' | 'apply' | 'newFile';

export type WebviewToExtension =
  | { type: 'ready' }
  | { type: 'send'; text: string }
  | { type: 'stop' }
  | { type: 'newChat' }
  | { type: 'openConversation'; id: string }
  | { type: 'deleteConversation'; id: string }
  | { type: 'selectModel'; key: string }
  | { type: 'setMode'; mode: ChatMode }
  | { type: 'attachFile' }
  | { type: 'attachSelection' }
  | { type: 'attachImage'; dataUrl: string; name: string; thumb?: string }
  | { type: 'removeChip'; id: string }
  | { type: 'toggleActiveEditor'; value: boolean }
  | { type: 'codeAction'; action: CodeActionType; code: string; language?: string }
  | { type: 'toolDecision'; toolCallId: string; approved: boolean }
  | { type: 'openToolDiff'; toolCallId: string }
  | { type: 'retry' }
  | { type: 'refreshModels' }
  | { type: 'modelAction'; action: 'pull' | 'load' | 'unload'; key?: string }
  | { type: 'openSettings' }
  | { type: 'openInEditor' }
  | { type: 'errorAction'; action: UiErrorAction }
  | { type: 'editMessage'; messageId: string }
  | { type: 'revertCheckpoint'; messageId: string }
  | { type: 'mentionQuery'; query: string; requestId: number }
  | { type: 'addMention'; item: MentionItem }
  | { type: 'exportChat' };

export type ExtensionToWebview =
  | { type: 'state'; state: ViewState }
  | { type: 'message'; message: UiMessage }
  | { type: 'delta'; messageId: string; text: string }
  | { type: 'busy'; busy: boolean; contextMeter?: ViewState['contextMeter'] }
  | { type: 'editorContext'; label?: string }
  | { type: 'prefill'; text: string }
  | { type: 'focusInput' }
  | { type: 'mentionResults'; requestId: number; items: MentionItem[] };
