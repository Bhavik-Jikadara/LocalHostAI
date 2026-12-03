import * as vscode from 'vscode';
import type { ChatMessage } from '../provider/types';
import type { ChatMode, ConversationSummary, UiMessage } from './protocol';

/** A UI message plus the exact model messages needed to replay it as history. */
export interface StoredMessage extends UiMessage {
  /** For user messages: one `user` message. For assistant turns: assistant/tool messages in order. */
  llm: ChatMessage[];
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  mode: ChatMode;
  messages: StoredMessage[];
}

const STORAGE_KEY = 'localhostAI.conversations.v1';
const MAX_CONVERSATIONS = 50;
const MAX_STORED_TOOL_OUTPUT = 6000;

/**
 * Persists chat conversations per workspace (VS Code workspaceState).
 */
export class ConversationStore {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<string>();
  /** Fires with the id of the conversation that changed. */
  public readonly onDidChange = this.onDidChangeEmitter.event;

  constructor(private readonly memento: vscode.Memento) {}

  public list(): ConversationSummary[] {
    return this.all()
      .filter((c) => c.messages.length > 0)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt }));
  }

  public get(id: string): Conversation | undefined {
    return this.all().find((c) => c.id === id);
  }

  public create(mode: ChatMode): Conversation {
    const now = Date.now();
    return { id: newId('c'), title: 'New chat', createdAt: now, updatedAt: now, mode, messages: [] };
  }

  public async save(conversation: Conversation): Promise<void> {
    if (conversation.messages.length === 0) {
      return;
    }
    conversation.updatedAt = Date.now();
    const compacted: Conversation = {
      ...conversation,
      messages: conversation.messages.map(compactForStorage),
    };
    const others = this.all().filter((c) => c.id !== conversation.id);
    const next = [compacted, ...others]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_CONVERSATIONS);
    await this.memento.update(STORAGE_KEY, next);
    this.onDidChangeEmitter.fire(conversation.id);
  }

  public async delete(id: string): Promise<void> {
    await this.memento.update(
      STORAGE_KEY,
      this.all().filter((c) => c.id !== id)
    );
    this.onDidChangeEmitter.fire(id);
  }

  public dispose(): void {
    this.onDidChangeEmitter.dispose();
  }

  private all(): Conversation[] {
    return this.memento.get<Conversation[]>(STORAGE_KEY, []);
  }
}

export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function toUiMessage(message: StoredMessage): UiMessage {
  // Strip replay data before sending to the webview.
  const { llm: _llm, ...ui } = message;
  return ui;
}

function compactForStorage(message: StoredMessage): StoredMessage {
  return {
    ...message,
    pending: undefined,
    llm: message.llm.map((m) => {
      // Images can be megabytes each; they stay in memory for this session only.
      const { images: _images, ...rest } = m;
      return rest.role === 'tool' && rest.content.length > MAX_STORED_TOOL_OUTPUT
        ? { ...rest, content: `${rest.content.slice(0, MAX_STORED_TOOL_OUTPUT)}\n[truncated]` }
        : rest;
    }),
  };
}
