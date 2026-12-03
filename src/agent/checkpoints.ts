import * as vscode from 'vscode';
import type { Logger } from '../utils/logger';
import { toWorkspaceRelative } from './paths';

/** Files larger than this are not snapshotted (the turn can then only be partly undone). */
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;

interface FileSnapshot {
  uri: string;
  /** Workspace-relative path for display. */
  path: string;
  /** Base64 of the content before the turn, or null when the file did not exist. */
  before: string | null;
}

interface StoredCheckpoint {
  messageId: string;
  createdAt: number;
  files: FileSnapshot[];
}

/**
 * Records the content of every file an agent turn changes, before the first change, so the
 * whole turn can be undone later. Snapshots live in the extension's workspace storage (on disk,
 * outside the repository) and in memory when no workspace storage exists.
 */
export class CheckpointStore {
  private readonly memory = new Map<string, StoredCheckpoint>();

  constructor(
    private readonly storageUri: vscode.Uri | undefined,
    private readonly logger: Logger
  ) {}

  /** Starts recording one agent turn. */
  public begin(messageId: string, root: vscode.Uri): TurnRecorder {
    return new TurnRecorder(messageId, root, (checkpoint) => this.save(checkpoint));
  }

  /** Restores the files of one turn to their state before it. Returns the paths restored. */
  public async restore(messageId: string): Promise<{ restored: string[]; failed: string[] }> {
    const checkpoint = await this.load(messageId);
    if (!checkpoint) {
      return { restored: [], failed: [] };
    }
    const restored: string[] = [];
    const failed: string[] = [];
    for (const file of checkpoint.files) {
      try {
        await restoreFile(vscode.Uri.parse(file.uri), file.before);
        restored.push(file.path);
      } catch (err) {
        this.logger.error(`Could not restore ${file.path}`, err);
        failed.push(file.path);
      }
    }
    return { restored, failed };
  }

  public async delete(messageId: string): Promise<void> {
    this.memory.delete(messageId);
    const uri = this.fileFor(messageId);
    if (uri) {
      await vscode.workspace.fs.delete(uri).then(undefined, () => undefined);
    }
  }

  private async save(checkpoint: StoredCheckpoint): Promise<void> {
    this.memory.set(checkpoint.messageId, checkpoint);
    const uri = this.fileFor(checkpoint.messageId);
    if (!uri) {
      return;
    }
    try {
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(JSON.stringify(checkpoint)));
    } catch (err) {
      this.logger.error('Could not save the agent checkpoint', err);
    }
  }

  private async load(messageId: string): Promise<StoredCheckpoint | undefined> {
    const cached = this.memory.get(messageId);
    if (cached) {
      return cached;
    }
    const uri = this.fileFor(messageId);
    if (!uri) {
      return undefined;
    }
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      return JSON.parse(new TextDecoder().decode(bytes)) as StoredCheckpoint;
    } catch {
      return undefined;
    }
  }

  private fileFor(messageId: string): vscode.Uri | undefined {
    const safe = messageId.replace(/[^\w-]/g, '_');
    return this.storageUri ? vscode.Uri.joinPath(this.storageUri, 'checkpoints', `${safe}.json`) : undefined;
  }
}

/** Snapshots files the first time a turn touches them. */
export class TurnRecorder {
  private readonly files = new Map<string, FileSnapshot>();

  constructor(
    private readonly messageId: string,
    private readonly root: vscode.Uri,
    private readonly persist: (checkpoint: StoredCheckpoint) => Promise<void>
  ) {}

  public async capture(uri: vscode.Uri): Promise<void> {
    const key = uri.toString();
    if (this.files.has(key)) {
      return;
    }
    let before: string | null = null;
    const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
    if (open) {
      before = Buffer.from(open.getText(), 'utf8').toString('base64');
    } else {
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        if (stat.size > MAX_SNAPSHOT_BYTES) {
          return;
        }
        before = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('base64');
      } catch {
        before = null; // New file: undo deletes it.
      }
    }
    this.files.set(key, { uri: key, path: toWorkspaceRelative(this.root.fsPath, uri.fsPath), before });
  }

  /** Workspace-relative paths captured so far. */
  public paths(): string[] {
    return [...this.files.values()].map((f) => f.path).sort();
  }

  public async finish(): Promise<void> {
    if (this.files.size > 0) {
      await this.persist({ messageId: this.messageId, createdAt: Date.now(), files: [...this.files.values()] });
    }
  }
}

async function restoreFile(uri: vscode.Uri, before: string | null): Promise<void> {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (before === null) {
    await vscode.workspace.fs.delete(uri, { useTrash: true }).then(undefined, async () => {
      await vscode.workspace.fs.delete(uri).then(undefined, () => undefined);
    });
    return;
  }
  const bytes = Buffer.from(before, 'base64');
  if (open && !open.isClosed) {
    // Keep the open editor in sync (and its undo stack) instead of writing behind its back.
    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, new vscode.Range(0, 0, open.lineCount, 0), bytes.toString('utf8'));
    if (await vscode.workspace.applyEdit(edit)) {
      await open.save();
      return;
    }
  }
  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
  await vscode.workspace.fs.writeFile(uri, bytes);
}
