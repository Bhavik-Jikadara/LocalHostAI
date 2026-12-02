/**
 * Message protocol between the extension host and the chat webview.
 * Shared by both sides; must not import `vscode` (the webview bundle includes it).
 */

export type ChatMode = 'ask' | 'agent';

export interface ContextChip {
  id: string;
  kind: 'file' | 'selection';
  label: string;
  detail?: string;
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
  error?: string;
  /** True while an assistant message is still streaming. */
  pending?: boolean;
}

export interface ConversationSummary {
  id: string;
  title: string;
  updatedAt: number;
}

export interface ModelOption {
  key: string;
  label: string;
  group: string;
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
  | { type: 'removeChip'; id: string }
  | { type: 'toggleActiveEditor'; value: boolean }
  | { type: 'codeAction'; action: CodeActionType; code: string; language?: string }
  | { type: 'toolDecision'; toolCallId: string; approved: boolean }
  | { type: 'openToolDiff'; toolCallId: string }
  | { type: 'retry' }
  | { type: 'refreshModels' }
  | { type: 'openSettings' }
  | { type: 'openInEditor' };

export type ExtensionToWebview =
  | { type: 'state'; state: ViewState }
  | { type: 'message'; message: UiMessage }
  | { type: 'delta'; messageId: string; text: string }
  | { type: 'busy'; busy: boolean }
  | { type: 'editorContext'; label?: string }
  | { type: 'prefill'; text: string }
  | { type: 'focusInput' };
