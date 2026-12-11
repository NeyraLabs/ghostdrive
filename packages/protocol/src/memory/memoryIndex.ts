/**
 * The personal memory index: passages from the person's notes and threads with their vectors, in memory while
 * the vault is open, sealed as one snapshot at rest (never plaintext on disk). Search is brute-force cosine over
 * unit vectors: 10,000 passages are ~4 million multiply-adds, a few milliseconds. Pure data structure, no I/O.
 */

/** The embedding model every index is built with, and its vector size. A different model means a new index. */
export const MEMORY_MODEL = 'Xenova/multilingual-e5-small';
export const MEMORY_DIM = 384;

export type MemoryKind = 'note' | 'thread' | 'file' | 'mail';

/** The shared vault a passage belongs to, when it is not the person's own. */
export interface MemoryGroup {
  readonly id: string;
  readonly name: string;
}

export interface MemoryChunk {
  readonly id: string;
  /**
   * The source this passage came from: "note:<id>", "thread:<id>", "file:<cid>"; for a group's content the same
   * under the group: "group:<groupId>/note:<id>", "group:<groupId>/file:<cid>".
   */
  readonly ref: string;
  readonly kind: MemoryKind;
  readonly title: string;
  readonly text: string;
  readonly updated: number;
  readonly group?: MemoryGroup;
}

export interface MemoryHit {
  readonly chunk: MemoryChunk;
  readonly score: number;
}

interface Header {
  readonly v: 1;
  readonly model: string;
  readonly dim: number;
  readonly chunks: readonly MemoryChunk[];
  /** Fingerprint of each indexed source, so unchanged sources are skipped. */
  readonly refs: Record<string, string>;
}

const MAGIC = 0x474d4931; // "GMI1"

export class MemoryIndex {
  private chunks: MemoryChunk[] = [];
  private vectors = new Float32Array(0);
  private readonly refs = new Map<string, string>();
  /** Row of each chunk id. */
  private rows = new Map<string, number>();

  constructor(readonly model: string, readonly dim: number) {}

  get size(): number { return this.chunks.length; }
  get sources(): number { return this.refs.size; }

  /** The fingerprint this source was indexed with, if any. */
  fingerprintOf(ref: string): string | undefined { return this.refs.get(ref); }
  refList(): string[] { return [...this.refs.keys()]; }

  private rebuildRows(): void {
    this.rows = new Map(this.chunks.map((c, i) => [c.id, i]));
  }

  /** Replaces every passage of `ref` with `chunks` and their `vectors` (unit vectors, one per chunk). */
  replaceRef(ref: string, fp: string, chunks: readonly MemoryChunk[], vectors: readonly Float32Array[]): void {
    if (chunks.length !== vectors.length) throw new Error('one vector per chunk');
    for (const v of vectors) if (v.length !== this.dim) throw new Error(`vector has ${v.length} dimensions, index has ${this.dim}`);
    this.removeRef(ref);
    const n = this.chunks.length;
    const next = new Float32Array((n + chunks.length) * this.dim);
    next.set(this.vectors);
    vectors.forEach((v, i) => next.set(v, (n + i) * this.dim));
    this.vectors = next;
    this.chunks.push(...chunks.map((c) => ({ ...c, ref })));
    this.refs.set(ref, fp);
    this.rebuildRows();
  }

  removeRef(ref: string): boolean {
    if (!this.refs.has(ref)) return false;
    const keep: number[] = [];
    this.chunks.forEach((c, i) => { if (c.ref !== ref) keep.push(i); });
    const next = new Float32Array(keep.length * this.dim);
    keep.forEach((row, i) => next.set(this.vectors.subarray(row * this.dim, (row + 1) * this.dim), i * this.dim));
    this.vectors = next;
    this.chunks = keep.map((i) => this.chunks[i] as MemoryChunk);
    this.refs.delete(ref);
    this.rebuildRows();
    return true;
  }

  /**
   * The `k` best passages for a unit query vector, above `minScore` (cosine), best first. `only` restricts the
   * answer to some passages (e.g. one group's, when answering another member's query).
   */
  search(query: Float32Array, k = 8, minScore = 0, only?: (chunk: MemoryChunk) => boolean): MemoryHit[] {
    if (query.length !== this.dim) throw new Error('query dimension mismatch');
    const n = this.chunks.length;
    const scores = new Float32Array(n);
    const d = this.dim;
    for (let i = 0; i < n; i++) {
      if (only && !only(this.chunks[i] as MemoryChunk)) { scores[i] = -2; continue; }
      let s = 0;
      const o = i * d;
      for (let j = 0; j < d; j++) s += (this.vectors[o + j] as number) * (query[j] as number);
      scores[i] = s;
    }
    const order = Array.from({ length: n }, (_, i) => i).filter((i) => (scores[i] as number) >= minScore && (scores[i] as number) > -2).sort((a, b) => (scores[b] as number) - (scores[a] as number));
    return order.slice(0, k).map((i) => ({ chunk: this.chunks[i] as MemoryChunk, score: scores[i] as number }));
  }

  /** One buffer: magic, header length, JSON header, then the vector matrix. */
  serialize(): Uint8Array {
    const header: Header = { v: 1, model: this.model, dim: this.dim, chunks: this.chunks, refs: Object.fromEntries(this.refs) };
    const json = new TextEncoder().encode(JSON.stringify(header));
    const pad = (4 - (json.length % 4)) % 4;
    const out = new Uint8Array(8 + json.length + pad + this.vectors.byteLength);
    const view = new DataView(out.buffer);
    view.setUint32(0, MAGIC);
    view.setUint32(4, json.length);
    out.set(json, 8);
    out.set(new Uint8Array(this.vectors.buffer, this.vectors.byteOffset, this.vectors.byteLength), 8 + json.length + pad);
    return out;
  }

  /** Reads a buffer from `serialize`; throws on a damaged or foreign buffer. */
  static deserialize(bytes: Uint8Array): MemoryIndex {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 8 || view.getUint32(0) !== MAGIC) throw new Error('not a memory index');
    const len = view.getUint32(4);
    if (8 + len > bytes.length) throw new Error('not a memory index');
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + len))) as Header;
    if (!header || typeof header !== 'object' || header.v !== 1 || typeof header.model !== 'string' || !Number.isSafeInteger(header.dim) || header.dim < 1
      || !Array.isArray(header.chunks) || !header.refs || typeof header.refs !== 'object' || Array.isArray(header.refs)
      || !Object.values(header.refs).every((fp) => typeof fp === 'string')) {
      throw new Error('unknown memory index version');
    }
    // A passage whose source is not in refs can never be removed or replaced (removeRef keys off refs),
    // so a snapshot that lost its refs would keep deleted text searchable for ever: it is damaged, refuse it.
    if (!header.chunks.every((c) => !!c && typeof c === 'object' && typeof c.ref === 'string' && Object.prototype.hasOwnProperty.call(header.refs, c.ref))) {
      throw new Error('memory index passage has no source');
    }
    const chunks: MemoryChunk[] = header.chunks.map((c: MemoryChunk): MemoryChunk => ({
      id: String(c.id), ref: String(c.ref), kind: c.kind, title: String(c.title), text: String(c.text), updated: Number(c.updated),
      ...(c.group && typeof c.group.id === 'string' && typeof c.group.name === 'string' ? { group: { id: c.group.id, name: c.group.name } } : {}),
    }));
    const pad = (4 - (len % 4)) % 4;
    const start = 8 + len + pad;
    const index = new MemoryIndex(header.model, header.dim);
    const expected = header.chunks.length * header.dim * 4;
    if (bytes.length - start !== expected) throw new Error('memory index vectors do not match its passages');
    index.chunks = chunks;
    index.vectors = new Float32Array(bytes.slice(start, start + expected).buffer);
    for (const [ref, fp] of Object.entries(header.refs)) index.refs.set(ref, fp);
    index.rebuildRows();
    return index;
  }
}
