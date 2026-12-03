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

const LEGACY_KEY = 'localhostAI.conversations.v1';
const INDEX_KEY = 'localhostAI.conversations.index.v2';
const CONVERSATION_KEY_PREFIX = 'localhostAI.conversation.';
const MAX_CONVERSATIONS = 50;
const MAX_STORED_TOOL_OUTPUT = 6000;

/** The storage this store needs (VS Code's Memento has this shape). */
export interface ConversationMemento {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void>;
}

interface IndexEntry {
  id: string;
  title: string;
  updatedAt: number;
}

/**
 * Persists chat conversations per workspace: one storage key per conversation plus a small
 * index, so saving one chat never rewrites the others. Views showing the same conversation
 * share one in-memory object, so they can't overwrite each other's messages.
 * Must not import `vscode` at runtime (unit tested).
 */
export class ConversationStore {
  private readonly listeners = new Set<(id: string) => void>();
  private readonly loaded = new Map<string, Conversation>();
  private index: IndexEntry[];
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly memento: ConversationMemento) {
    this.index = memento.get<IndexEntry[]>(INDEX_KEY) ?? [];
    const legacy = memento.get<Conversation[]>(LEGACY_KEY);
    if (legacy && legacy.length > 0) {
      this.migrate(legacy);
    }
  }

  /** Fires with the id of the conversation that changed. */
  public onDidChange(listener: (id: string) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  public list(): ConversationSummary[] {
    return [...this.index].sort((a, b) => b.updatedAt - a.updatedAt).map((c) => ({ ...c }));
  }

  public get(id: string): Conversation | undefined {
    const cached = this.loaded.get(id);
    if (cached) {
      return cached;
    }
    if (!this.index.some((c) => c.id === id)) {
      return undefined;
    }
    const stored = this.memento.get<Conversation>(CONVERSATION_KEY_PREFIX + id);
    if (stored) {
      this.loaded.set(id, stored);
    }
    return stored;
  }

  public create(mode: ChatMode): Conversation {
    const now = Date.now();
    const conversation: Conversation = { id: newId('c'), title: 'New chat', createdAt: now, updatedAt: now, mode, messages: [] };
    this.loaded.set(conversation.id, conversation);
    return conversation;
  }

  public save(conversation: Conversation): Promise<void> {
    if (conversation.messages.length === 0) {
      return this.writes;
    }
    conversation.updatedAt = Date.now();
    this.loaded.set(conversation.id, conversation);
    const compacted: Conversation = { ...conversation, messages: conversation.messages.map(compactForStorage) };
    const entry: IndexEntry = { id: conversation.id, title: conversation.title, updatedAt: conversation.updatedAt };
    const next = [entry, ...this.index.filter((c) => c.id !== conversation.id)].sort((a, b) => b.updatedAt - a.updatedAt);
    const dropped = next.slice(MAX_CONVERSATIONS);
    this.index = next.slice(0, MAX_CONVERSATIONS);
    const index = this.index;
    return this.enqueue(async () => {
      await this.memento.update(CONVERSATION_KEY_PREFIX + conversation.id, compacted);
      for (const old of dropped) {
        this.loaded.delete(old.id);
        await this.memento.update(CONVERSATION_KEY_PREFIX + old.id, undefined);
      }
      await this.memento.update(INDEX_KEY, index);
      this.fire(conversation.id);
    });
  }

  public delete(id: string): Promise<void> {
    this.index = this.index.filter((c) => c.id !== id);
    this.loaded.delete(id);
    const index = this.index;
    return this.enqueue(async () => {
      await this.memento.update(CONVERSATION_KEY_PREFIX + id, undefined);
      await this.memento.update(INDEX_KEY, index);
      this.fire(id);
    });
  }

  public dispose(): void {
    this.listeners.clear();
  }

  /** Moves conversations from the single v1 key into one key each. */
  private migrate(legacy: Conversation[]): void {
    const known = new Set(this.index.map((c) => c.id));
    for (const c of legacy) {
      if (c && typeof c.id === 'string' && Array.isArray(c.messages) && c.messages.length > 0 && !known.has(c.id)) {
        this.index.push({ id: c.id, title: c.title, updatedAt: c.updatedAt });
        known.add(c.id);
      }
    }
    this.index.sort((a, b) => b.updatedAt - a.updatedAt);
    this.index = this.index.slice(0, MAX_CONVERSATIONS);
    const keep = new Set(this.index.map((c) => c.id));
    const index = this.index;
    void this.enqueue(async () => {
      for (const c of legacy) {
        if (keep.has(c.id) && this.memento.get(CONVERSATION_KEY_PREFIX + c.id) === undefined) {
          await this.memento.update(CONVERSATION_KEY_PREFIX + c.id, c);
        }
      }
      await this.memento.update(INDEX_KEY, index);
      await this.memento.update(LEGACY_KEY, undefined);
    });
    // Until the writes land, reads come from the legacy copies.
    for (const c of legacy) {
      if (keep.has(c.id)) {
        this.loaded.set(c.id, c);
      }
    }
  }

  /** Runs storage writes one at a time, in order. */
  private enqueue(write: () => Promise<void>): Promise<void> {
    this.writes = this.writes.then(write, write);
    return this.writes;
  }

  private fire(id: string): void {
    for (const listener of this.listeners) {
      try {
        listener(id);
      } catch {
        // A listener's failure must not stop the others.
      }
    }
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
