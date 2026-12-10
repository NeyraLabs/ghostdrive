/**
 * Drive: the protocol facade. Put a file → get a read capability. Give a read capability → get the file.
 * Everything that touches the network is a `Blockstore`; everything that touches keys is a `KeyRing`.
 */

import { cidOf, createSha256, sha256, toHex, fromHex, bytesEqual } from './cid.js';
import { chunk, chunkStream, DEFAULT_CHUNKING, CHUNKING_ALGO, MAX_PLAINTEXT_CHUNK, type ChunkingParams } from './chunker.js';
import type { KeyRing} from './crypto.js';
import { ContentCipher, base64urlDecode, base64urlEncode, type KeyPolicy } from './crypto.js';
import {
  decodeChunkList, decodeManifest, encodeChunkList, encodeManifest, formatCap, parseCap, MAX_REFS_PER_BLOCK,
  type ChunkRef, type FileManifest, type ListRef, type ReadCap,
} from './manifest.js';
import type { Blockstore } from './blockstore.js';

export interface PutProgress {
  readonly phase: 'chunking' | 'encrypting' | 'manifest' | 'done';
  readonly done: number;
  readonly total: number;
}

export interface PutOptions {
  readonly name?: string;
  readonly mime?: string;
  readonly policy?: KeyPolicy;
  readonly chunking?: ChunkingParams;
  readonly onProgress?: (p: PutProgress) => void;
  /** Parallel encrypt+store workers (default 8: measured best on 200 MB, 4 → 8 is +14%, 16 is slower). */
  readonly concurrency?: number;
  /** Chunk refs per manifest/list block (default MAX_REFS_PER_BLOCK; lower only in tests). */
  readonly maxRefsPerBlock?: number;
}

export interface PutStats {
  readonly chunks: number;
  readonly bytesStored: number;
  readonly bytesDeduped: number;
  readonly elapsedMs: number;
}

export interface PutResult {
  readonly cap: ReadCap;
  readonly capString: string;
  readonly manifest: FileManifest;
  readonly stats: PutStats;
}

export interface GetResult {
  readonly bytes: Uint8Array;
  readonly manifest: FileManifest;
}

export interface VerifyResult {
  readonly ok: boolean;
  readonly manifestPresent: boolean;
  readonly missing: readonly string[];
  readonly corrupt: readonly string[];
}

export class DriveError extends Error {
  override readonly name = 'DriveError';
}

/**
 * At most `limit` calls in flight, results by index. `order` is the order the items are started in (default: as
 * given); readFile passes a random permutation so the sources of a file never see its blocks asked in sequence.
 */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>, order?: readonly number[]): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const n = next++;
      if (n >= items.length) return;
      const i = order ? order[n]! : n;
      out[i] = await fn(items[i] as T, i);
    }
  });
  await Promise.all(workers);
  return out;
}

/** 0 … n-1 in random order (Fisher–Yates on crypto randomness). */
export function randomOrder(n: number): number[] {
  const out = Array.from({ length: n }, (_, i) => i);
  const rnd = new Uint32Array(n);
  for (let o = 0; o < n; o += 16_384) globalThis.crypto.getRandomValues(rnd.subarray(o, o + 16_384)); // 64 KiB per call at most
  for (let i = n - 1; i > 0; i--) {
    const j = rnd[i]! % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

async function* listSource<T>(items: readonly T[]): AsyncGenerator<T> {
  for (const x of items) yield x;
}

/** mapLimit over a stream: at most `limit` calls in flight, results in input order. */
async function mapLimitStream<T, R>(items: AsyncIterable<T>, limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  const inflight: Promise<R>[] = [];
  for await (const item of items) {
    const p = fn(item);
    p.catch(() => undefined); // awaited in order below; this only keeps an early failure from being "unhandled"
    inflight.push(p);
    if (inflight.length >= Math.max(1, limit)) out.push(await (inflight.shift() as Promise<R>));
  }
  for (const p of inflight) out.push(await p);
  return out;
}

/** Resolve a manifest's chunk refs, loading chunk-list blocks when the file is large. */
async function resolveChunks(
  store: Blockstore, cipher: ContentCipher, manifest: FileManifest,
): Promise<{ refs: ChunkRef[]; listCids: string[] }> {
  if (manifest.lists === undefined) return { refs: [...manifest.chunks], listCids: [] };
  const lists = await mapLimit(manifest.lists, 16, async (l: ListRef) => {
    const block = await store.get(l.cid);
    if (block === undefined) throw new DriveError(`chunk list block ${l.cid} not found`);
    const refs = decodeChunkList(await cipher.decryptList(block));
    if (refs.length !== l.count) throw new DriveError(`chunk list ${l.cid} has ${refs.length} refs, manifest says ${l.count}`);
    return refs;
  });
  return { refs: lists.flat(), listCids: manifest.lists.map((l) => l.cid) };
}

export interface ReadOptions {
  /** Chunk blocks requested at once (default 32: over the swarm they travel as one want-list; locally it is disk reads). */
  readonly concurrency?: number;
}

/** Read a file with nothing but a capability and a block source. No KeyRing needed. */
export async function readFile(store: Blockstore, cap: ReadCap | string, options: ReadOptions = {}): Promise<GetResult> {
  const c = typeof cap === 'string' ? parseCap(cap) : cap;
  const cipher = await ContentCipher.fromKey(c.key);
  const manifestBlock = await store.get(c.cid);
  if (manifestBlock === undefined) throw new DriveError(`manifest block ${c.cid} not found`);
  const manifest = decodeManifest(await cipher.decryptManifest(manifestBlock));
  const { refs } = await resolveChunks(store, cipher, manifest);

  const parts = await mapLimit(refs, options.concurrency ?? 32, async (ref) => {
    const block = await store.get(ref.cid);
    if (block === undefined) throw new DriveError(`chunk block ${ref.cid} not found`);
    return ref.k ? (await ContentCipher.fromKey(base64urlDecode(ref.k))).decryptChunk(block) : cipher.decryptChunk(block);
  }, randomOrder(refs.length));

  // Validate the decrypted total before allocating manifest.size: a crafted
  // capability can claim a huge size over tiny chunks (issue #28).
  let total = 0;
  for (const p of parts) total += p.length;
  if (total > manifest.size) throw new DriveError('decrypted size exceeds manifest size');
  if (total !== manifest.size) throw new DriveError('decrypted size differs from manifest size');
  const bytes = new Uint8Array(manifest.size);
  let o = 0;
  for (const p of parts) {
    bytes.set(p, o);
    o += p.length;
  }
  if (!bytesEqual(await sha256(bytes), fromHex(manifest.plaintextHash))) throw new DriveError('plaintext hash mismatch');
  return { bytes, manifest };
}

export interface StreamOptions {
  /** Chunk blocks fetched ahead of the reader (default 32): memory stays near `readAhead` × 256 KiB. */
  readonly readAhead?: number;
}

/**
 * Read a file as a stream of plaintext pieces, in order, with a bounded read-ahead: the first bytes arrive after one
 * chunk instead of after the whole file, and memory does not grow with the file. Every piece is already
 * authenticated (its block is checked against its CID and AES-GCM refuses a changed ciphertext); the whole-file
 * SHA-256 is checked after the last piece, and the stream throws there on a mismatch, so a consumer that writes
 * pieces out must treat a late error as "this file is corrupt" (an HTTP server closes the connection short).
 */
export async function* readFileStream(store: Blockstore, cap: ReadCap | string, options: StreamOptions = {}): AsyncGenerator<Uint8Array, FileManifest> {
  const c = typeof cap === 'string' ? parseCap(cap) : cap;
  const cipher = await ContentCipher.fromKey(c.key);
  const manifestBlock = await store.get(c.cid);
  if (manifestBlock === undefined) throw new DriveError(`manifest block ${c.cid} not found`);
  const manifest = decodeManifest(await cipher.decryptManifest(manifestBlock));
  const { refs } = await resolveChunks(store, cipher, manifest);
  const ahead = Math.max(1, options.readAhead ?? 32);
  const fetchPiece = async (ref: ChunkRef): Promise<Uint8Array> => {
    const block = await store.get(ref.cid);
    if (block === undefined) throw new DriveError(`chunk block ${ref.cid} not found`);
    return ref.k ? (await ContentCipher.fromKey(base64urlDecode(ref.k))).decryptChunk(block) : cipher.decryptChunk(block);
  };
  const hash = createSha256();
  const inflight: Promise<Uint8Array>[] = [];
  let next = 0;
  const fill = (): void => {
    while (inflight.length < ahead && next < refs.length) {
      const p = fetchPiece(refs[next++] as ChunkRef);
      p.catch(() => undefined); // awaited in order below
      inflight.push(p);
    }
  };
  let total = 0;
  fill();
  while (inflight.length > 0) {
    const piece = await (inflight.shift() as Promise<Uint8Array>);
    fill();
    total += piece.length;
    if (total > manifest.size) throw new DriveError('decrypted size exceeds manifest size');
    hash.update(piece);
    yield piece;
  }
  if (total !== manifest.size) throw new DriveError('decrypted size differs from manifest size');
  if (!bytesEqual(await hash.digest(), fromHex(manifest.plaintextHash))) throw new DriveError('plaintext hash mismatch');
  return manifest;
}

/** Decrypt only the manifest (cheap) — for listings, verification and block enumeration. */
export async function readManifest(store: Blockstore, cap: ReadCap | string): Promise<FileManifest> {
  const c = typeof cap === 'string' ? parseCap(cap) : cap;
  const cipher = await ContentCipher.fromKey(c.key);
  const block = await store.get(c.cid);
  if (block === undefined) throw new DriveError(`manifest block ${c.cid} not found`);
  return decodeManifest(await cipher.decryptManifest(block));
}

/** All block CIDs a capability depends on (manifest first). */
export async function blocksOf(store: Blockstore, cap: ReadCap | string): Promise<string[]> {
  const c = typeof cap === 'string' ? parseCap(cap) : cap;
  const manifest = await readManifest(store, c);
  const { refs, listCids } = await resolveChunks(store, await ContentCipher.fromKey(c.key), manifest);
  return [c.cid, ...listCids, ...refs.map((r) => r.cid)];
}

/** Check that every block exists and verifies in `store` without decrypting chunk payloads. */
export async function verifyFile(store: Blockstore, cap: ReadCap | string): Promise<VerifyResult> {
  const c = typeof cap === 'string' ? parseCap(cap) : cap;
  let manifest: FileManifest;
  try {
    manifest = await readManifest(store, c);
  } catch {
    return { ok: false, manifestPresent: false, missing: [c.cid], corrupt: [] };
  }
  const missing: string[] = [];
  const corrupt: string[] = [];
  let refs: ChunkRef[];
  try {
    refs = (await resolveChunks(store, await ContentCipher.fromKey(c.key), manifest)).refs;
  } catch {
    for (const l of manifest.lists ?? []) if (!(await store.has(l.cid))) missing.push(l.cid);
    return { ok: false, manifestPresent: true, missing, corrupt: missing.length ? [] : ['chunk-list'] };
  }
  await mapLimit(refs, 6, async (ref) => {
    try {
      const block = await store.get(ref.cid);
      if (block === undefined) missing.push(ref.cid);
      else if (block.length !== ref.size) corrupt.push(ref.cid);
    } catch {
      corrupt.push(ref.cid);
    }
  });
  return { ok: missing.length === 0 && corrupt.length === 0, manifestPresent: true, missing, corrupt };
}

export class Drive {
  constructor(readonly store: Blockstore, readonly keys: KeyRing) {}

  async putFile(data: Uint8Array, options: PutOptions = {}): Promise<PutResult> {
    const chunking = options.chunking ?? DEFAULT_CHUNKING;
    const report = options.onProgress ?? (() => undefined);
    report({ phase: 'chunking', done: 0, total: 1 });
    const plaintextHash = await sha256(data);
    const pieces = chunk(data, chunking);
    let done = 0;
    report({ phase: 'encrypting', done, total: pieces.length });
    return this.ingest(listSource(pieces), plaintextHash, data.length, options, () => {
      done += 1;
      report({ phase: 'encrypting', done, total: pieces.length });
    }, pieces.length);
  }

  /**
   * putFile for data that does not fit in memory: `open` is called twice (a hash pass, then a chunk-and-encrypt pass)
   * and must yield the same bytes both times. The result is identical to putFile of the same bytes, so convergent
   * deduplication and capabilities do not depend on how a file was ingested. Progress counts bytes.
   */
  async putStream(open: () => AsyncIterable<Uint8Array>, options: PutOptions = {}): Promise<PutResult> {
    const chunking = options.chunking ?? DEFAULT_CHUNKING;
    const report = options.onProgress ?? (() => undefined);
    let size = 0;
    const hasher = createSha256();
    for await (const piece of open()) {
      hasher.update(piece);
      size += piece.length;
      report({ phase: 'chunking', done: size, total: 0 });
    }
    const plaintextHash = await hasher.digest();
    let done = 0;
    report({ phase: 'encrypting', done, total: size });
    let seen = 0;
    const counted = async function* (): AsyncGenerator<Uint8Array> {
      for await (const piece of open()) { seen += piece.length; yield piece; }
    };
    const result = await this.ingest(chunkStream(counted(), chunking), plaintextHash, size, options, (n) => {
      done += n;
      report({ phase: 'encrypting', done, total: size });
    }, size);
    if (seen !== size) throw new DriveError('the stream changed between the hash pass and the encryption pass');
    return result;
  }

  private async ingest(
    pieces: AsyncIterable<Uint8Array>, plaintextHash: Uint8Array, size: number, options: PutOptions,
    onPiece: (bytes: number) => void, total: number,
  ): Promise<PutResult> {
    const started = (typeof performance !== 'undefined' ? performance : Date).now();
    const chunking = options.chunking ?? DEFAULT_CHUNKING;
    // Random per-object keys by default: a public CID then says nothing about plaintext
    // equality. 'convergent' (keyed per owner) is opt-in for vaults that want dedup across their own versions.
    const policy: KeyPolicy = options.policy ?? 'random';
    const report = options.onProgress ?? (() => undefined);

    const key = await this.keys.fileKey(plaintextHash, policy);
    const cipher = await ContentCipher.fromKey(key);

    let bytesStored = 0;
    let bytesDeduped = 0;

    const refs = await mapLimitStream(pieces, options.concurrency ?? 8, async (piece): Promise<ChunkRef> => {
      // Convergent: each chunk under its own content-derived key, so chunks shared by versions deduplicate.
      // Random: one random file key, no deduplication by design.
      const chunkKey = policy === 'convergent' ? await this.keys.chunkKey(await sha256(piece)) : null;
      // Padded to a size class: holders of the block see its class, not the chunk's exact length.
      const block = await (chunkKey ? await ContentCipher.fromKey(chunkKey) : cipher).encryptChunkPadded(piece, MAX_PLAINTEXT_CHUNK);
      const cid = await cidOf(block);
      if (await this.store.has(cid)) {
        bytesDeduped += block.length;
      } else {
        await this.store.put(cid, block);
        bytesStored += block.length;
      }
      onPiece(piece.length);
      return chunkKey ? { cid, size: block.length, k: base64urlEncode(chunkKey) } : { cid, size: block.length };
    });

    report({ phase: 'manifest', done: total, total });

    const store = async (block: Uint8Array): Promise<string> => {
      const cid = await cidOf(block);
      if (await this.store.has(cid)) bytesDeduped += block.length;
      else { await this.store.put(cid, block); bytesStored += block.length; }
      return cid;
    };

    const perBlock = Math.min(options.maxRefsPerBlock ?? MAX_REFS_PER_BLOCK, MAX_REFS_PER_BLOCK);
    let lists: ListRef[] | undefined;
    if (refs.length > perBlock) {
      lists = [];
      for (let i = 0; i < refs.length; i += perBlock) {
        const part = refs.slice(i, i + perBlock);
        lists.push({ cid: await store(await cipher.encryptList(encodeChunkList(part))), count: part.length });
      }
      if (lists.length > MAX_REFS_PER_BLOCK) throw new DriveError('file too large for a two-level manifest');
    }

    const manifest: FileManifest = {
      v: 3,
      type: 'file',
      name: options.name ?? 'untitled',
      mime: options.mime ?? 'application/octet-stream',
      size,
      plaintextHash: toHex(plaintextHash),
      chunks: lists ? [] : refs,
      ...(lists ? { lists } : {}),
      chunking: { algo: CHUNKING_ALGO, min: chunking.min, avg: chunking.avg, max: chunking.max },
      enc: { algo: 'AES-256-GCM', policy },
    };
    const manifestCID = await store(await cipher.encryptManifest(encodeManifest(manifest)));

    const cap: ReadCap = { cid: manifestCID, key };
    report({ phase: 'done', done: total, total });
    return {
      cap,
      capString: formatCap(cap),
      manifest,
      stats: {
        chunks: refs.length,
        bytesStored,
        bytesDeduped,
        elapsedMs: (typeof performance !== 'undefined' ? performance : Date).now() - started,
      },
    };
  }

  getFile(cap: ReadCap | string): Promise<GetResult> { return readFile(this.store, cap); }
  getManifest(cap: ReadCap | string): Promise<FileManifest> { return readManifest(this.store, cap); }
  verify(cap: ReadCap | string): Promise<VerifyResult> { return verifyFile(this.store, cap); }
  blocks(cap: ReadCap | string): Promise<string[]> { return blocksOf(this.store, cap); }
}
