import * as vscode from 'vscode';
import { toWorkspaceRelative } from '../agent/paths';
import { isEmbeddingModelName } from '../provider/capabilities';
import { LocalHostAiError } from '../provider/errors';
import { OpenAiCompatibleClient } from '../provider/openAiCompatibleClient';
import type { ExtensionServices } from '../services/llmSession';
import { isSensitiveFileName } from '../utils/sensitive';
import { fenceCode } from '../utils/text';
import {
  chunkText,
  decodeVector,
  dot,
  embeddingInput,
  encodeVector,
  isIndexableText,
  normalize,
  rankEmbeddingModels,
  selectTop,
  type ScoredRange,
} from './chunker';

const INDEX_VERSION = 1;
const MAX_FILE_BYTES = 256 * 1024;
const EMBED_BATCH = 16;
const EXCLUDED_DIRS = [
  'node_modules', '.git', 'dist', 'out', 'build', '.next', '.nuxt', '.venv', 'venv', '__pycache__',
  'target', 'release', 'coverage', '.vscode-test', 'vendor', 'bin', 'obj',
];
const EXCLUDED_FILES = '*.{png,jpg,jpeg,gif,webp,ico,svg,pdf,zip,gz,tar,7z,exe,dll,so,dylib,woff,woff2,ttf,eot,mp3,mp4,mov,lock,min.js,min.css,map,vsix,bin,dat,db,sqlite}';

interface IndexedChunk {
  startLine: number;
  endLine: number;
  vector: Float32Array;
}

interface IndexedFile {
  mtime: number;
  chunks: IndexedChunk[];
}

interface StoredIndex {
  version: number;
  model: string;
  files: Record<string, { mtime: number; chunks: Array<{ s: number; e: number; v: string }> }>;
}

export interface CodebaseSettings {
  embeddingModel: string;
  maxFiles: number;
  topK: number;
}

export interface EmbeddingTarget {
  client: OpenAiCompatibleClient;
  model: string;
  label: string;
}

export interface SearchHit extends ScoredRange {
  text: string;
}

export type IndexState = 'empty' | 'indexing' | 'ready' | 'error';

function getCodebaseSettings(): CodebaseSettings {
  const cfg = vscode.workspace.getConfiguration('localhostAI.codebase');
  return {
    embeddingModel: cfg.get<string>('embeddingModel', '').trim(),
    maxFiles: Math.min(20000, Math.max(50, cfg.get<number>('maxFiles', 3000))),
    topK: Math.min(30, Math.max(1, cfg.get<number>('topK', 8))),
  };
}

/**
 * A semantic index of one workspace folder, built with a local embedding model (for example
 * `nomic-embed-text` or `bge-m3` on Ollama). Vectors are stored in the extension's workspace
 * storage, never in the repository. After the first build, only changed files are re-embedded.
 */
export class CodebaseIndex implements vscode.Disposable {
  private files = new Map<string, IndexedFile>();
  private model = '';
  private loaded = false;
  private building: Promise<void> | undefined;
  private readonly dirty = new Set<string>();
  private readonly watcher: vscode.FileSystemWatcher;
  private readonly onDidChangeStateEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeState = this.onDidChangeStateEmitter.event;
  public state: IndexState = 'empty';
  public lastError: string | undefined;

  constructor(
    private readonly folder: vscode.WorkspaceFolder,
    private readonly services: ExtensionServices
  ) {
    this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '**/*'));
    const mark = (uri: vscode.Uri): void => {
      if (this.files.size > 0) {
        this.dirty.add(toWorkspaceRelative(folder.uri.fsPath, uri.fsPath));
      }
    };
    this.watcher.onDidChange(mark);
    this.watcher.onDidCreate(mark);
    this.watcher.onDidDelete(mark);
  }

  public get fileCount(): number {
    return this.files.size;
  }

  public get chunkCount(): number {
    let n = 0;
    for (const f of this.files.values()) {
      n += f.chunks.length;
    }
    return n;
  }

  public get modelName(): string {
    return this.model;
  }

  /** True when an index exists (in memory or on disk) for the current embedding model. */
  public async isAvailable(): Promise<boolean> {
    await this.loadFromDisk();
    return this.files.size > 0;
  }

  /**
   * Builds or refreshes the index. The first build embeds every file; later builds only embed
   * files whose modification time changed.
   */
  public build(
    progress?: vscode.Progress<{ message?: string; increment?: number }>,
    signal?: AbortSignal
  ): Promise<void> {
    if (!this.building) {
      this.building = this.doBuild(progress, signal).finally(() => {
        this.building = undefined;
      });
    }
    return this.building;
  }

  /** Returns the most relevant code ranges for `query`, building or refreshing the index first. */
  public async search(query: string, signal?: AbortSignal, topK?: number): Promise<SearchHit[]> {
    const target = this.resolveTarget();
    await this.loadFromDisk();
    if (this.files.size === 0 || this.model !== target.model) {
      await this.build(undefined, signal);
    } else if (this.dirty.size > 0) {
      await this.refreshDirty(target, signal);
    }
    if (this.files.size === 0) {
      return [];
    }
    const [raw] = await target.client.embed(target.model, [query], { signal, timeoutMs: 60000 });
    const q = normalize(raw);
    const scored: ScoredRange[] = [];
    for (const [path, file] of this.files) {
      for (const chunk of file.chunks) {
        scored.push({ path, startLine: chunk.startLine, endLine: chunk.endLine, score: dot(q, chunk.vector) });
      }
    }
    const k = topK ?? getCodebaseSettings().topK;
    const top = selectTop(scored, k, 0.2);
    const hits: SearchHit[] = [];
    for (const r of top) {
      const text = await this.readLines(r.path, r.startLine, r.endLine);
      if (text !== undefined) {
        hits.push({ ...r, text });
      }
    }
    return hits;
  }

  public async clear(): Promise<void> {
    this.files.clear();
    this.dirty.clear();
    this.state = 'empty';
    this.loaded = true;
    const uri = this.storageFile();
    if (uri) {
      await vscode.workspace.fs.delete(uri).then(undefined, () => undefined);
    }
    this.onDidChangeStateEmitter.fire();
  }

  public dispose(): void {
    this.watcher.dispose();
    this.onDidChangeStateEmitter.dispose();
  }

  // -------------------------------------------------------------------------------------------

  /** Picks the embedding model: the setting, else the best installed embedding model. */
  public resolveTarget(): EmbeddingTarget {
    const { discovery, modelInfo, registry } = this.services;
    const settings = getCodebaseSettings();
    const embeddingModels = discovery
      .getAllModels()
      .filter((m) => !modelInfo.getCapabilities(m.providerId, m.id).chat || isEmbeddingModelName(m.id));
    let chosen = settings.embeddingModel
      ? discovery.getAllModels().find((m) => m.id === settings.embeddingModel)
      : undefined;
    if (!chosen && !settings.embeddingModel) {
      const active = registry.getActiveModel();
      const ranked = rankEmbeddingModels(embeddingModels.map((m) => m.id));
      // Prefer the server the chat model runs on.
      const sameServer = ranked.find((id) =>
        embeddingModels.some((m) => m.id === id && m.providerId === active?.providerId)
      );
      const id = sameServer ?? ranked[0];
      chosen = embeddingModels.find((m) => m.id === id && (!sameServer || m.providerId === active?.providerId));
    }
    if (!chosen) {
      throw new LocalHostAiError(
        'NO_MODELS_FOUND',
        settings.embeddingModel
          ? `The embedding model '${settings.embeddingModel}' (localhostAI.codebase.embeddingModel) is not available on any running server.`
          : 'No embedding model found. Install one, for example `ollama pull nomic-embed-text`, then try again.'
      );
    }
    const endpoint = discovery.getStatuses().find((s) => s.endpoint.id === chosen?.providerId)?.endpoint;
    if (!endpoint) {
      throw new LocalHostAiError('SERVER_OFFLINE', `${chosen.providerLabel} is not reachable.`);
    }
    return {
      client: new OpenAiCompatibleClient(endpoint, this.services.logger),
      model: chosen.id,
      label: `${chosen.id} on ${chosen.providerLabel}`,
    };
  }

  private async doBuild(
    progress?: vscode.Progress<{ message?: string; increment?: number }>,
    signal?: AbortSignal
  ): Promise<void> {
    const target = this.resolveTarget();
    await this.loadFromDisk();
    if (this.model && this.model !== target.model) {
      // Vectors from different models are not comparable.
      this.files.clear();
    }
    this.model = target.model;
    this.setState('indexing');
    try {
      const uris = await this.listFiles();
      const seen = new Set<string>();
      const todo: Array<{ uri: vscode.Uri; path: string; mtime: number }> = [];
      for (const uri of uris) {
        const path = toWorkspaceRelative(this.folder.uri.fsPath, uri.fsPath);
        seen.add(path);
        let stat: vscode.FileStat;
        try {
          stat = await vscode.workspace.fs.stat(uri);
        } catch {
          continue;
        }
        if (stat.size > MAX_FILE_BYTES) {
          this.files.delete(path);
          continue;
        }
        if (this.files.get(path)?.mtime !== stat.mtime) {
          todo.push({ uri, path, mtime: stat.mtime });
        }
      }
      for (const path of [...this.files.keys()]) {
        if (!seen.has(path)) {
          this.files.delete(path);
        }
      }
      this.dirty.clear();

      let done = 0;
      for (const item of todo) {
        if (signal?.aborted) {
          throw new LocalHostAiError('ABORTED', 'Indexing was cancelled.');
        }
        await this.indexFile(target, item.uri, item.path, item.mtime, signal);
        done++;
        progress?.report({ message: `${done}/${todo.length} files`, increment: 100 / Math.max(1, todo.length) });
        // Save every 100 files so a cancelled first build is not lost.
        if (done % 100 === 0) {
          await this.saveToDisk();
        }
      }
      await this.saveToDisk();
      this.setState('ready');
      this.services.logger.info(
        `Codebase index for ${this.folder.name}: ${this.files.size} files, ${this.chunkCount} chunks (${target.label}); ${todo.length} re-embedded.`
      );
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.setState(this.files.size > 0 ? 'ready' : 'error');
      await this.saveToDisk();
      throw err;
    }
  }

  private async refreshDirty(target: EmbeddingTarget, signal?: AbortSignal): Promise<void> {
    const paths = [...this.dirty];
    this.dirty.clear();
    for (const path of paths) {
      const uri = vscode.Uri.joinPath(this.folder.uri, path);
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        if (stat.type !== vscode.FileType.File || !this.shouldIndex(path) || stat.size > MAX_FILE_BYTES) {
          this.files.delete(path);
          continue;
        }
        if (this.files.get(path)?.mtime !== stat.mtime) {
          await this.indexFile(target, uri, path, stat.mtime, signal);
        }
      } catch {
        this.files.delete(path);
      }
    }
    await this.saveToDisk();
  }

  private async indexFile(
    target: EmbeddingTarget,
    uri: vscode.Uri,
    path: string,
    mtime: number,
    signal?: AbortSignal
  ): Promise<void> {
    let text: string;
    try {
      text = new TextDecoder('utf-8').decode(await vscode.workspace.fs.readFile(uri));
    } catch {
      this.files.delete(path);
      return;
    }
    if (!isIndexableText(text)) {
      this.files.set(path, { mtime, chunks: [] });
      return;
    }
    const chunks = chunkText(text);
    const indexed: IndexedChunk[] = [];
    for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
      const batch = chunks.slice(i, i + EMBED_BATCH);
      const vectors = await target.client.embed(
        target.model,
        batch.map((c) => embeddingInput(path, c)),
        { signal }
      );
      batch.forEach((c, j) => indexed.push({ startLine: c.startLine, endLine: c.endLine, vector: normalize(vectors[j]) }));
    }
    this.files.set(path, { mtime, chunks: indexed });
  }

  private shouldIndex(path: string): boolean {
    const parts = path.split('/');
    return !isSensitiveFileName(path) && !parts.some((p) => EXCLUDED_DIRS.includes(p));
  }

  private async listFiles(): Promise<vscode.Uri[]> {
    const exclude = `{${EXCLUDED_DIRS.map((d) => `**/${d}/**`).join(',')},**/${EXCLUDED_FILES}}`;
    const uris = await vscode.workspace.findFiles(
      new vscode.RelativePattern(this.folder, '**/*'),
      exclude,
      getCodebaseSettings().maxFiles
    );
    return uris.filter((u) => this.shouldIndex(toWorkspaceRelative(this.folder.uri.fsPath, u.fsPath)));
  }

  private async readLines(path: string, start: number, end: number): Promise<string | undefined> {
    try {
      const uri = vscode.Uri.joinPath(this.folder.uri, path);
      const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
      const text = open ? open.getText() : new TextDecoder('utf-8').decode(await vscode.workspace.fs.readFile(uri));
      return text.split(/\r?\n/).slice(start - 1, end).join('\n');
    } catch {
      return undefined;
    }
  }

  private setState(state: IndexState): void {
    this.state = state;
    if (state !== 'error') {
      this.lastError = undefined;
    }
    this.onDidChangeStateEmitter.fire();
  }

  private storageFile(): vscode.Uri | undefined {
    const base = this.services.context.storageUri;
    if (!base) {
      return undefined;
    }
    const safe = this.folder.name.replace(/[^\w.-]/g, '_');
    return vscode.Uri.joinPath(base, 'codebase', `${safe}-${this.folder.index}.json`);
  }

  private async loadFromDisk(): Promise<void> {
    if (this.loaded) {
      return;
    }
    this.loaded = true;
    const uri = this.storageFile();
    if (!uri) {
      return;
    }
    try {
      const stored = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri))) as StoredIndex;
      if (stored.version !== INDEX_VERSION) {
        return;
      }
      this.model = stored.model;
      for (const [path, file] of Object.entries(stored.files)) {
        this.files.set(path, {
          mtime: file.mtime,
          chunks: file.chunks.map((c) => ({ startLine: c.s, endLine: c.e, vector: decodeVector(c.v) })),
        });
      }
      if (this.files.size > 0) {
        this.state = 'ready';
        // Files may have changed while VS Code was closed: re-check them all on the next search.
        for (const path of this.files.keys()) {
          this.dirty.add(path);
        }
      }
    } catch {
      // No index yet.
    }
  }

  private async saveToDisk(): Promise<void> {
    const uri = this.storageFile();
    if (!uri) {
      return;
    }
    const stored: StoredIndex = { version: INDEX_VERSION, model: this.model, files: {} };
    for (const [path, file] of this.files) {
      stored.files[path] = {
        mtime: file.mtime,
        chunks: file.chunks.map((c) => ({ s: c.startLine, e: c.endLine, v: encodeVector(c.vector) })),
      };
    }
    try {
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(JSON.stringify(stored)));
    } catch (err) {
      this.services.logger.error('Could not save the codebase index', err);
    }
  }
}

/** One index per workspace folder, created on first use. */
export class CodebaseIndexManager implements vscode.Disposable {
  private readonly indexes = new Map<string, CodebaseIndex>();

  constructor(private readonly services: ExtensionServices) {}

  public get(folder: vscode.WorkspaceFolder): CodebaseIndex {
    const key = folder.uri.toString();
    let index = this.indexes.get(key);
    if (!index) {
      index = new CodebaseIndex(folder, this.services);
      this.indexes.set(key, index);
    }
    return index;
  }

  /** Formats search hits as prompt context. */
  public static format(hits: readonly SearchHit[]): string {
    return hits
      .map((h) => `### ${h.path}:${h.startLine}-${h.endLine}\n${fenceCode('', h.text)}`)
      .join('\n\n');
  }

  public dispose(): void {
    this.indexes.forEach((i) => i.dispose());
    this.indexes.clear();
  }
}
