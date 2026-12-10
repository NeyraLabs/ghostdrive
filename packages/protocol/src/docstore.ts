/**
 * Local-first documents: Automerge CRDTs persisted as encrypted Ghostdrive blocks.
 *
 *   change  → Automerge.saveSince(previous heads) → sealDoc → block (CID) → appended to the head record
 *   every N changes → Automerge.save → one snapshot block; the head record restarts from it
 *   load    → snapshot + changes, each opened and fed to Automerge.loadIncremental
 *
 * The head record ({snapshot, changes}) is sealed and kept on this device only. Blocks are ciphertext under a
 * per-document key, so any peer may store or relay them. Devices of the same user exchange head records over a
 * sealed channel (see @ghostdrive/swarm DocSync), fetch the blocks they miss, and merge.
 * Automerge is passed in, so the browser can load its Wasm lazily and Node uses its own build.
 */

import type * as AutomergeModule from '@automerge/automerge';
import { cidOf } from './cid.js';
import { base64urlDecode, base64urlEncode } from './crypto.js';
import type { Blockstore } from './blockstore.js';
import type { KeyRing } from './crypto.js';
import type { SnapshotStore } from './localIndex.js';

export type AutomergeApi = typeof AutomergeModule;
export type Doc<T> = AutomergeModule.Doc<T>;

/** What one device tells another about a document. All fields are opaque without the user's keys. */
export interface DocHead {
  readonly docId: string;
  /** Automerge heads (change hashes) of the current state. */
  readonly heads: readonly string[];
  readonly snapshot?: string;
  readonly changes: readonly string[];
  /**
   * The newest change blocks themselves (CID → sealed bytes, base64url), so a device that is one edit behind merges
   * from the announcement without a block round trip. The bytes are the same ciphertext the block exchange would
   * deliver and are checked against their CIDs the same way; older peers ignore the field.
   */
  readonly inline?: Readonly<Record<string, string>>;
}

/** Newest change blocks carried in a head record: at most this many, and at most this many bytes. */
export const INLINE_MAX_BLOCKS = 4;
export const INLINE_MAX_BYTES = 16 * 1024;

export interface DocStoreOptions {
  readonly automerge: AutomergeApi;
  /** Where encrypted document blocks go. In the browser, the same store that holds file blocks. */
  readonly blocks: Blockstore;
  readonly keys: KeyRing;
  /** Where sealed head records live (OPFS or IndexedDB in the browser, memory in tests). */
  readonly heads: SnapshotStore;
  /** Write a fresh snapshot after this many change blocks. Default 32. */
  readonly compactEvery?: number;
  /**
   * Merges `incoming` (Automerge saves or change chunks, in order) into `local` (a whole save) somewhere else — a
   * worker in the browser — and answers the merged document as one save, or null to merge here. Used only for
   * remote data of at least {@link OFF_THREAD_MERGE_BYTES}: loading one compacted save costs the page about a third
   * of applying the changes, and the applying happens off the page.
   */
  readonly mergeElsewhere?: (local: Uint8Array, incoming: readonly Uint8Array[]) => Promise<Uint8Array | null>;
}

/** Remote data from this size on is merged through `mergeElsewhere` when the store has one. */
export const OFF_THREAD_MERGE_BYTES = 64 * 1024;

const DOC_ID = /^[a-z0-9][a-z0-9:._-]{0,63}$/i;
/** A remote head record listing more blocks than this is refused (a well-behaved device compacts long before). */
const MAX_REMOTE_BLOCKS = 512;

interface Loaded {
  doc: Doc<unknown>;
  snapshot?: string;
  changes: string[];
}

interface StoredHead {
  readonly snapshot?: string;
  readonly changes: readonly string[];
}

/** Whether a change was made on this device or merged from another one. */
export type ChangeSource = 'local' | 'remote';

export class DocStoreError extends Error {
  override readonly name = 'DocStoreError';
}

export class DocStore {
  private readonly loaded = new Map<string, Promise<Loaded>>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly listeners = new Set<(docId: string, source: ChangeSource) => void>();
  private readonly compactEvery: number;
  /**
   * Blocks already merged into each loaded document (our own and other devices'). A device compacts after merging,
   * so its own list no longer names the other device's change blocks; without this it fetched every one of them
   * again, one by one, on each later edit. Memory only, so it never claims a block that is not in the document.
   */
  private readonly merged = new Map<string, Set<string>>();

  constructor(private readonly opts: DocStoreOptions) {
    this.compactEvery = Math.max(1, opts.compactEvery ?? 32);
  }

  private get am(): AutomergeApi { return this.opts.automerge; }

  private static check(docId: string): void {
    if (!DOC_ID.test(docId)) throw new DocStoreError(`invalid document id: ${docId}`);
  }

  private headName(docId: string): string {
    // Percent-encode everything outside [a-z0-9.-] (in practice ':' and '_', the only such
    // characters DOC_ID allows): sanitizing both to '_' made 'a:b' and 'a_b' share one head
    // record, so the second document could never be written or loaded. '%' itself cannot
    // appear in a docId, so the encoding is injective.
    const encoded = docId.replace(/[^a-z0-9.-]/gi, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
    return `doc-${this.opts.keys.keyId}-${encoded}.sealed`;
  }

  /** The pre-encoding head-record name, where ':' and '_' both became '_'. Read-only fallback. */
  private legacyHeadName(docId: string): string {
    return `doc-${this.opts.keys.keyId}-${docId.replace(/[^a-z0-9._-]/gi, '_')}.sealed`;
  }

  /** Runs `fn` after every earlier operation on the same document. */
  private serial<R>(docId: string, fn: () => Promise<R>): Promise<R> {
    const prev = this.locks.get(docId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(docId, next.catch(() => undefined));
    return next;
  }

  private async readBlock(docId: string, cid: string): Promise<Uint8Array> {
    const sealed = await this.opts.blocks.get(cid);
    if (!sealed) throw new DocStoreError(`missing document block ${cid}`);
    return this.opts.keys.openDoc(docId, sealed);
  }

  private async writeBlock(docId: string, plain: Uint8Array): Promise<string> {
    const sealed = await this.opts.keys.sealDoc(docId, plain);
    const cid = await cidOf(sealed);
    await this.opts.blocks.put(cid, sealed);
    return cid;
  }

  private async persistHead(docId: string, l: Loaded): Promise<void> {
    const record: StoredHead = { ...(l.snapshot ? { snapshot: l.snapshot } : {}), changes: l.changes };
    const sealed = await this.opts.keys.sealBytes(new TextEncoder().encode(JSON.stringify(record)), `doc-head/${docId}`);
    await this.opts.heads.write(this.headName(docId), sealed);
  }

  private load(docId: string): Promise<Loaded> {
    DocStore.check(docId);
    let p = this.loaded.get(docId);
    if (!p) {
      p = (async () => {
        let sealed = await this.opts.heads.read(this.headName(docId));
        let doc = this.am.init<unknown>();
        let plain: Uint8Array | undefined;
        if (sealed) {
          plain = await this.opts.keys.openBytes(sealed, `doc-head/${docId}`);
        } else {
          // A head record written before the injective encoding lives under the legacy name,
          // which a ':'/'_' twin document shares. The seal context names the docId, so a
          // record that does not open here is the twin's, not this document's: treat it as
          // absent rather than failing every load of this document. (A corrupt legacy record
          // of this document is indistinguishable from the twin's and is likewise skipped;
          // the next persist writes the encoded name and leaves the legacy file untouched.)
          const legacy = this.legacyHeadName(docId);
          sealed = legacy === this.headName(docId) ? undefined : await this.opts.heads.read(legacy);
          if (sealed) {
            try { plain = await this.opts.keys.openBytes(sealed, `doc-head/${docId}`); } catch { plain = undefined; }
          }
        }
        if (!plain) return { doc, changes: [] };
        const head = JSON.parse(new TextDecoder().decode(plain)) as StoredHead;
        for (const cid of [...(head.snapshot ? [head.snapshot] : []), ...head.changes]) {
          doc = this.am.loadIncremental(doc, await this.readBlock(docId, cid));
        }
        return { doc, ...(head.snapshot ? { snapshot: head.snapshot } : {}), changes: [...head.changes] };
      })();
      this.loaded.set(docId, p);
      p.catch(() => this.loaded.delete(docId));
    }
    return p;
  }

  /** The blocks merged into a document so far, starting with the ones its own head record names. */
  private mergedOf(docId: string, l: Loaded): Set<string> {
    let set = this.merged.get(docId);
    if (!set) { set = new Set(); this.merged.set(docId, set); }
    if (l.snapshot) set.add(l.snapshot);
    for (const cid of l.changes) set.add(cid);
    if (set.size > 4096) { set.clear(); if (l.snapshot) set.add(l.snapshot); for (const cid of l.changes) set.add(cid); }
    return set;
  }

  private notify(docId: string, source: ChangeSource): void {
    for (const l of this.listeners) { try { l(docId, source); } catch { /* listener errors are not ours */ } }
  }

  /** Called after any local or remote change to a document. Returns an unsubscribe function. */
  onChange(listener: (docId: string, source: ChangeSource) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** The current state of a document; an empty document if it was never written on this device. */
  async get<T>(docId: string): Promise<Doc<T>> {
    return (await this.load(docId)).doc as Doc<T>;
  }

  /** Applies a local change, stores it as one encrypted block, and compacts every `compactEvery` changes. */
  change<T>(docId: string, fn: AutomergeModule.ChangeFn<T>): Promise<Doc<T>> {
    return this.serial(docId, async () => {
      const l = await this.load(docId);
      const before = this.am.getHeads(l.doc);
      const next = this.am.change(l.doc as Doc<T>, fn);
      const after = this.am.getHeads(next);
      if (after.length === before.length && after.every((h, i) => h === before[i])) return next; // no-op change
      await this.commit(docId, l, next, before);
      return next;
    });
  }

  /**
   * A local change made from an earlier state, `heads`: what an editor last saw. Automerge applies it there and merges it
   * with everything since (another device's words included), where `change` would diff against the current state and
   * undo them. Returns the merged document and the heads of this change alone, the state the editor now shows, for the
   * next edit. Unknown heads (from before a reload) fall back to `change`.
   */
  changeAt<T>(docId: string, heads: readonly string[], fn: AutomergeModule.ChangeFn<T>): Promise<{ doc: Doc<T>; heads: readonly string[] }> {
    return this.serial(docId, async () => {
      const l = await this.load(docId);
      const before = this.am.getHeads(l.doc);
      const known = heads.length > 0 && this.am.hasHeads(l.doc, [...heads]);
      const res = known ? this.am.changeAt(l.doc as Doc<T>, [...heads], fn) : { newDoc: this.am.change(l.doc as Doc<T>, fn), newHeads: null };
      const next = res.newDoc;
      const after = this.am.getHeads(next);
      if (after.length === before.length && after.every((h, i) => h === before[i])) return { doc: next, heads: known ? [...heads] : after };
      await this.commit(docId, l, next, before);
      return { doc: next, heads: res.newHeads ?? after };
    });
  }

  /**
   * Records a local change: its block, then the head record that lists it. Until the head is written the change is
   * not recorded, so if that fails the document in memory goes back to what the head says: the caller sees the
   * error, and its retry applies the change once instead of twice (a block written without a head is never read).
   */
  private async commit(docId: string, l: Loaded, next: Doc<unknown>, before: readonly string[]): Promise<void> {
    const cid = await this.writeBlock(docId, this.am.saveSince(next, [...before]));
    const was = { changes: l.changes, snapshot: l.snapshot };
    l.doc = next;
    l.changes = [...l.changes, cid];
    try {
      if (l.changes.length >= this.compactEvery) await this.compact(docId, l);
      else await this.persistHead(docId, l);
    } catch (err) {
      // Automerge outdates a document once it is changed: the way back is a writable copy of `next` as it was at `before`
      l.doc = this.am.clone(this.am.view(next, [...before]), { actor: this.am.getActorId(next) });
      l.changes = was.changes;
      if (was.snapshot === undefined) delete l.snapshot; else l.snapshot = was.snapshot;
      throw err;
    }
    this.notify(docId, 'local');
  }

  private async compact(docId: string, l: Loaded): Promise<void> {
    l.snapshot = await this.writeBlock(docId, this.am.save(l.doc));
    l.changes = [];
    await this.persistHead(docId, l);
  }

  /**
   * The head record to announce to this user's other devices, with the newest change blocks inline (up to
   * {@link INLINE_MAX_BLOCKS} / {@link INLINE_MAX_BYTES}) so a device one edit behind needs no block fetch.
   */
  async head(docId: string, opts: { inline?: boolean } = {}): Promise<DocHead> {
    const l = await this.load(docId);
    const base: DocHead = {
      docId, heads: this.am.getHeads(l.doc), changes: [...l.changes],
      ...(l.snapshot ? { snapshot: l.snapshot } : {}),
    };
    if (opts.inline === false || l.changes.length === 0) return base;
    const inline: Record<string, string> = {};
    let bytes = 0;
    for (const cid of l.changes.slice(-INLINE_MAX_BLOCKS).reverse()) {
      const sealed = await this.opts.blocks.get(cid).catch(() => undefined);
      if (!sealed || bytes + sealed.length > INLINE_MAX_BYTES) break;
      inline[cid] = base64urlEncode(sealed);
      bytes += sealed.length;
    }
    return Object.keys(inline).length ? { ...base, inline } : base;
  }

  /**
   * `doc` with `incoming` applied, in order: through `mergeElsewhere` when the incoming data is large and the store
   * has one (the result must carry the same heads as merging here, or it is not used), else here.
   */
  private async mergeIncoming(doc: Doc<unknown>, incoming: readonly Uint8Array[]): Promise<Doc<unknown>> {
    const size = incoming.reduce((n, b) => n + b.length, 0);
    if (this.opts.mergeElsewhere && size >= OFF_THREAD_MERGE_BYTES) {
      const saved = await this.opts.mergeElsewhere(this.am.save(doc), incoming).catch(() => null);
      if (saved) {
        try {
          const merged = this.am.load<unknown>(saved);
          // the merged save must contain everything this device had and everything that came in
          if (this.am.hasHeads(merged, this.am.getHeads(doc))) return merged;
        } catch { /* a bad answer: merge here */ }
      }
    }
    let out = doc;
    for (const b of incoming) out = this.am.loadIncremental(out, b);
    return out;
  }

  /** The whole document as one Automerge save; null when it was never written on this device. */
  async exportSaved(docId: string): Promise<Uint8Array | null> {
    const l = await this.load(docId);
    return this.am.getHeads(l.doc).length === 0 ? null : this.am.save(l.doc);
  }

  /**
   * Merges a whole saved document (from {@link exportSaved}, possibly under another key ring) into this store and
   * writes it as a fresh snapshot sealed with this store's keys. Returns true when the document changed.
   */
  mergeSaved(docId: string, saved: Uint8Array): Promise<boolean> {
    DocStore.check(docId);
    return this.serial(docId, async () => {
      const l = await this.load(docId);
      const before = this.am.getHeads(l.doc);
      const doc = await this.mergeIncoming(l.doc, [saved]);
      const after = this.am.getHeads(doc);
      if (after.length === before.length && after.every((h, i) => h === before[i])) return false;
      l.doc = doc;
      await this.compact(docId, l);
      this.notify(docId, 'remote');
      return true;
    });
  }

  /**
   * Merges another device's state. Blocks are read from `blocks` (pass a swarm-backed store to fetch the ones
   * this device lacks; every block is checked against its CID there, and against the document key here).
   * Returns true when the document changed. A merged result is saved as a new snapshot.
   */
  importRemote(remote: DocHead, blocks: Blockstore = this.opts.blocks): Promise<boolean> {
    DocStore.check(remote.docId);
    const cids = [...(remote.snapshot ? [remote.snapshot] : []), ...remote.changes];
    if (cids.length > MAX_REMOTE_BLOCKS) return Promise.reject(new DocStoreError('remote head lists too many blocks'));
    // The blocks are gathered before taking the document's turn: a merge whose blocks came inline must not wait
    // behind another import's network fetch (a presence blob carries none, and its fetch can take seconds).
    const gathered = new Map<string, Uint8Array>();
    const gather = async (want: readonly string[]): Promise<void> => {
      await Promise.all(want.filter((cid) => !gathered.has(cid)).map(async (cid) => {
        const carried = remote.inline?.[cid];
        if (typeof carried === 'string') {
          try {
            const bytes = base64urlDecode(carried);
            if ((await cidOf(bytes)) === cid) { gathered.set(cid, bytes); return; }
          } catch { /* a bad inline copy is fetched instead */ }
        }
        const got = await blocks.get(cid);
        if (!got) throw new DocStoreError(`could not fetch document block ${cid}`);
        if ((await cidOf(got)) !== cid) throw new DocStoreError(`block ${cid} does not match its CID`);
        gathered.set(cid, got);
      }));
    };
    const lacking = async (): Promise<string[] | undefined> => {
      const l = await this.load(remote.docId);
      if (this.am.hasHeads(l.doc, [...remote.heads])) return undefined; // we already have everything they have
      const merged = this.mergedOf(remote.docId, l);
      return cids.filter((cid) => !merged.has(cid));
    };
    return (async () => {
      const first = await lacking();
      if (!first) return false;
      // Inline bytes first (no round trip), the rest from `blocks` all at once; each one is checked against its CID.
      await gather(first);
      return this.serial(remote.docId, async () => {
        const l = await this.load(remote.docId);
        if (this.am.hasHeads(l.doc, [...remote.heads])) return false;
        const merged = this.mergedOf(remote.docId, l);
        const missing = cids.filter((cid) => !merged.has(cid));
        await gather(missing); // nothing new unless the document was reset meanwhile
        const sealed = missing.map((cid) => gathered.get(cid));
        const opened: Uint8Array[] = [];
        for (let i = 0; i < missing.length; i++) opened.push(await this.opts.keys.openDoc(remote.docId, sealed[i] as Uint8Array));
        const doc = await this.mergeIncoming(l.doc, opened);
        for (const cid of missing) merged.add(cid);
        const before = this.am.getHeads(l.doc);
        const after = this.am.getHeads(doc);
        if (after.length === before.length && after.every((h, i) => h === before[i])) return false;
        l.doc = doc;
        await this.compact(remote.docId, l);
        this.notify(remote.docId, 'remote');
        return true;
      });
    })();
  }
}
