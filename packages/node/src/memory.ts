/**
 * The node as the always-on memory: the same index a client keeps (notes, threads, readable files as passages with
 * vectors; @ghostdrive/protocol memory/*), built here from the documents a backup node holds, embedded in-process
 * with Transformers.js on the CPU, sealed with the vault keys at rest, and searched by the API and the MCP server.
 * A model change rebuilds the index; only changed sources are re-embedded. Nothing leaves the machine but the
 * one-time weight download.
 */
import { join } from 'node:path';
import {
  CONSENT_DOC, MAIL_DOC, MEMORY_DIM, MEMORY_MODEL, MemoryIndex, chunksOf, fileRef, fileSource, fingerprintOf, groupFileRef, groupFileSource, groupNoteSources, isIndexableFile, noteSources, readFile, threadSources,
  type Blockstore, type ChatDocLike, type DocStore, type KeyRing, type MemoryChunk, type MemoryGroup, type MemoryHit, type NotesDocLike, type SnapshotStore, type SourceDoc, type VaultEntry,
} from '@ghostdrive/protocol';

export const NOTES_DOC = 'notes:v1';
export const CHAT_DOC = 'chat:v1';
export const FILES_DOC_ID = 'files:v1';
const SNAPSHOT_PURPOSE = 'memory-index/v1';
const EMBED_BATCH = 16;
/** Files the node reads for passages: text only (PDF and DOCX extraction stays in the client for now). */
const TEXT_MIME = /^(text\/|application\/(json|xml|x-yaml|yaml|csv|x-ndjson))/i;
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|xml|yml|yaml|log|html?)$/i;
const MAX_TEXT_CHARS = 12_000;

export type EmbedKind = 'query' | 'passage';
export interface Embedder {
  embed(texts: readonly string[], kind: EmbedKind): Promise<Float32Array[]>;
}

/** multilingual-e5-small through Transformers.js (Node build, CPU, int8), weights cached under `cacheDir`. */
export class TransformersEmbedder implements Embedder {
  private pipe: Promise<(texts: string[], opts: { pooling: 'mean'; normalize: boolean }) => Promise<{ data: Float32Array | number[]; dims: number[] }>> | null = null;
  constructor(private readonly cacheDir: string, private readonly log: (s: string) => void = () => undefined) {}

  private load() {
    this.pipe ??= (async () => {
      const t = await import('@huggingface/transformers');
      t.env.cacheDir = this.cacheDir;
      t.env.allowLocalModels = false;
      this.log(`memory: loading ${MEMORY_MODEL} (first time downloads ~120 MB into ${this.cacheDir})`);
      const p = await t.pipeline('feature-extraction', MEMORY_MODEL, { dtype: 'q8' });
      this.log('memory: model ready');
      return (texts: string[], opts: { pooling: 'mean'; normalize: boolean }) => p(texts, opts) as Promise<{ data: Float32Array | number[]; dims: number[] }>;
    })();
    this.pipe.catch(() => { this.pipe = null; });
    return this.pipe;
  }

  async embed(texts: readonly string[], kind: EmbedKind): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const run = await this.load();
    const out = await run(texts.map((t) => `${kind}: ${t}`), { pooling: 'mean', normalize: true });
    const data = out.data instanceof Float32Array ? out.data : Float32Array.from(out.data);
    const dim = out.dims[out.dims.length - 1] ?? MEMORY_DIM;
    return texts.map((_, i) => data.slice(i * dim, (i + 1) * dim));
  }
}

/** A group this node is a member of, as the index reads it. */
export interface GroupSource {
  readonly group: MemoryGroup;
  readonly docs: DocStore;
  readonly files: () => Promise<readonly VaultEntry[]>;
}

export interface NodeMemoryOptions {
  readonly keys: KeyRing;
  readonly docs: DocStore;
  readonly reader: Blockstore;
  readonly listFiles: () => Promise<readonly VaultEntry[]>;
  /** The owner's groups open on this node; their notes and files join the index under `group:<id>/…`. */
  readonly groups?: () => readonly GroupSource[];
  /** More of the owner's own sources, re-read when `MAIL_DOC` changes. */
  readonly extraSources?: () => Promise<readonly SourceDoc[]>;
  readonly store: SnapshotStore;
  readonly embedder: Embedder;
  /** Quiet time after a document change before re-indexing. Default 3 s. */
  readonly settleMs?: number;
  readonly log?: (s: string) => void;
}

export interface NodeMemoryStats {
  passages: number;
  sources: number;
  pending: number;
  indexing: boolean;
  lastIndexed: number;
  error: string | null;
}

export class NodeMemory {
  private index = new MemoryIndex(MEMORY_MODEL, MEMORY_DIM);
  readonly stats: NodeMemoryStats = { passages: 0, sources: 0, pending: 0, indexing: false, lastIndexed: 0, error: null };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private off: (() => void) | null = null;
  private running: Promise<void> = Promise.resolve();
  private dirty = false;

  constructor(private readonly opts: NodeMemoryOptions) {}

  private get log(): (s: string) => void { return this.opts.log ?? (() => undefined); }
  private snapshotName(): string { return `memory-${this.opts.keys.keyId}.sealed`; }

  async start(): Promise<void> {
    try {
      const sealed = await this.opts.store.read(this.snapshotName());
      if (sealed) {
        const plain = await this.opts.keys.openBytes(sealed, SNAPSHOT_PURPOSE);
        const index = MemoryIndex.deserialize(plain);
        if (index.model === MEMORY_MODEL && index.dim === MEMORY_DIM) this.index = index;
      }
    } catch { /* damaged or old: rebuild */ }
    this.count();
    this.off = this.opts.docs.onChange((docId) => { if (docId === NOTES_DOC || docId === CHAT_DOC || docId === FILES_DOC_ID || docId === MAIL_DOC) this.schedule(); });
    this.schedule();
  }

  async stop(): Promise<void> {
    this.off?.(); this.off = null;
    if (this.timer) clearTimeout(this.timer);
    await this.running.catch(() => undefined);
    await this.persist();
  }

  private count(): void { this.stats.passages = this.index.size; this.stats.sources = this.index.sources; }

  /** Something the index reads has changed (a group document, a mirrored file): re-index after the quiet time. */
  touch(): void { if (this.off) this.schedule(); }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; void this.reindex(); }, this.opts.settleMs ?? 3_000);
    if (typeof this.timer === 'object' && 'unref' in this.timer) (this.timer as { unref(): void }).unref();
  }

  private async persist(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    try {
      const plain = this.index.serialize();
      await this.opts.store.write(this.snapshotName(), await this.opts.keys.sealBytes(plain, SNAPSHOT_PURPOSE));
    } catch (err) { this.dirty = true; this.stats.error = `could not save the memory index: ${err instanceof Error ? err.message : String(err)}`; }
  }

  /** The file's text, '' when it holds none to index, or null when it could not be read this pass (retried next pass). */
  private async fileText(f: VaultEntry): Promise<string | null> {
    if (!(TEXT_MIME.test(f.mime) || TEXT_EXT.test(f.name))) return '';
    try {
      const { bytes } = await readFile(this.opts.reader, f.capString);
      if (bytes.subarray(0, 4096).includes(0)) return '';
      return new TextDecoder().decode(bytes).slice(0, MAX_TEXT_CHARS);
    } catch { return null; }
  }

  /** Embeds what changed since the last pass and drops what is gone. Serialised; a call during a pass queues one more. */
  reindex(): Promise<void> {
    this.running = this.running.then(() => this.pass()).catch((err: unknown) => { this.stats.error = err instanceof Error ? err.message : String(err); });
    return this.running;
  }

  private async pass(): Promise<void> {
    const { docs, embedder } = this.opts;
    const [notes, chat, files] = await Promise.all([docs.get<NotesDocLike>(NOTES_DOC), docs.get<ChatDocLike>(CHAT_DOC), this.opts.listFiles()]);
    const sources: SourceDoc[] = [...noteSources(notes), ...threadSources(chat), ...(await this.opts.extraSources?.() ?? [])];
    const readable = files.filter(isIndexableFile);
    const groupFiles: { group: MemoryGroup; entry: VaultEntry }[] = [];
    for (const g of this.opts.groups?.() ?? []) {
      const [gNotes, gFiles] = await Promise.all([g.docs.get<NotesDocLike>(NOTES_DOC), g.files()]);
      sources.push(...groupNoteSources(g.group, gNotes));
      for (const entry of gFiles) if (isIndexableFile(entry)) groupFiles.push({ group: g.group, entry });
    }
    const live = new Set([...sources.map((s) => s.ref), ...readable.map((f) => fileRef(f.cid)), ...groupFiles.map((f) => groupFileRef(f.group.id, f.entry.cid))]);
    for (const ref of this.index.refList()) if (!live.has(ref)) { this.index.removeRef(ref); this.dirty = true; }
    const changed = sources.filter((s) => this.index.fingerprintOf(s.ref) !== fingerprintOf(s));
    const newFiles = readable.filter((f) => this.index.fingerprintOf(fileRef(f.cid)) !== f.cid);
    const newGroupFiles = groupFiles.filter((f) => this.index.fingerprintOf(groupFileRef(f.group.id, f.entry.cid)) !== f.entry.cid);
    this.stats.pending = changed.length + newFiles.length + newGroupFiles.length;
    if (this.stats.pending === 0) { this.count(); await this.persist(); return; }
    this.stats.indexing = true;
    try {
      const embedSource = async (d: SourceDoc, fp: string): Promise<void> => {
        const chunks = chunksOf(d);
        const vectors: Float32Array[] = [];
        for (let i = 0; i < chunks.length; i += EMBED_BATCH) vectors.push(...await embedder.embed(chunks.slice(i, i + EMBED_BATCH).map((c) => c.text), 'passage'));
        this.index.replaceRef(d.ref, fp, chunks, vectors);
        this.dirty = true;
        this.stats.pending = Math.max(0, this.stats.pending - 1);
        this.count();
      };
      for (const d of changed) await embedSource(d, fingerprintOf(d));
      // A file that could not be read is left unindexed (its fingerprint unset), so the next pass tries again
      // instead of remembering it as unreadable for good.
      let failedReads = 0;
      for (const f of newFiles) {
        const text = await this.fileText(f);
        if (text === null) { failedReads++; this.stats.pending = Math.max(0, this.stats.pending - 1); continue; }
        await embedSource(fileSource(f, text), f.cid);
      }
      for (const f of newGroupFiles) {
        const text = await this.fileText(f.entry);
        if (text === null) { failedReads++; this.stats.pending = Math.max(0, this.stats.pending - 1); continue; }
        await embedSource(groupFileSource(f.group, f.entry, text), f.entry.cid);
      }
      this.stats.error = failedReads ? `could not read ${failedReads} file(s) for the memory index; retried on the next pass` : null;
      this.stats.lastIndexed = Date.now();
      this.log(`memory: ${this.index.size} passages from ${this.index.sources} sources`);
    } finally {
      this.stats.indexing = false;
      await this.persist();
    }
  }

  /** Best passages for a question, best first, above `minScore` (cosine); `only` keeps some passages (one kind). */
  async search(query: string, k = 8, minScore = 0.78, only?: (chunk: MemoryChunk) => boolean): Promise<MemoryHit[]> {
    const q = query.trim();
    if (!q || this.index.size === 0) return [];
    const [vec] = await this.opts.embedder.embed([q], 'query');
    return vec ? this.index.search(vec, k, minScore, only) : [];
  }

  /** Best passages for a ready vector (another member's shared-memory query), optionally some passages only. */
  searchVector(vector: Float32Array, k = 8, minScore = 0, only?: (chunk: MemoryChunk) => boolean): MemoryHit[] {
    if (this.index.size === 0 || vector.length !== this.index.dim) return [];
    return this.index.search(vector, k, minScore, only);
  }
}

/** Where a repository keeps its local models and the sealed index. */
export const memoryDirs = (repoPath: string): { models: string; snapshots: string } => ({ models: join(repoPath, 'models'), snapshots: join(repoPath, 'docs') });

export { CONSENT_DOC };
