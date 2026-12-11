/**
 * Unique replicas (scheme `ghostdrive/replica/v1`): every deal holds its shard XOR a keystream of its own, so no two
 * deals ever store the same bytes, even for the hot tier's three copies of one file.
 *
 * Without this, a hot pin's three shards are the file itself, the file again (same CIDs) and a constant multiple of it
 * (erasure.ts, RS(1,2)): an operator holding two of them stores one and answers both deals' challenges. With it, deal d
 * stores w = shard ⊕ ChaCha20(k_d), commits to w (its own root and segments; verifySegment and the escrow are
 * unchanged), and answering another deal's challenges takes that deal's whole w: a second copy's worth of disk, or k_d,
 * which no provider ever sees.
 *
 *   k_set  = HKDF-SHA256(ikm = owner vault root, salt = SCHEME, info = "set:" ‖ setId)
 *   k_d    = HKDF-SHA256(ikm = k_set, salt = SCHEME, info = "deal:" ‖ shard index ‖ ":" ‖ nonce)
 *   w_i    = block_i ⊕ ChaCha20(k_d, nonce = u32le(i) ‖ 0^8)      (i: the block's position in the shard)
 *
 * The nonce is fresh for every deal (a replacement or a move gets new bytes and a new root), so even one provider
 * offered the same shard twice never holds two equal copies. Whitening is not encryption: the blocks are already
 * ciphertext of the file key. k_set unlocks no content, so handing it to a repair delegate (who rebuilds shards while
 * the owner is offline) or putting it next to a capability costs nothing but the uniqueness against that holder.
 *
 * Reads by someone other than the owner (planned, docs/PINNING.md): a sealed per-file manifest
 * carries the k_d of each deal the reader may read, never k_set, so a reader that is also a provider can pair up only
 * the deals it was given. Not built yet: today only the owner's node derives k_set, from its vault root.
 */

import { chacha20 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { Blockstore } from './blockstore.js';
import { cidOf } from './cid.js';

export const REPLICA_SCHEME = 'ghostdrive/replica/v1';

/** What a deal stores under the scheme: its nonce and the CIDs of its whitened blocks, in commitment order. */
export interface ReplicaRecord {
  readonly v: 1;
  /** 16 random bytes, hex: makes k_d unique to this deal. */
  readonly nonce: string;
  readonly cids: readonly string[];
}

const enc = new TextEncoder();
const SALT = enc.encode(REPLICA_SCHEME);
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** The per-file key every deal key derives from. `ikm` is the owner's vault root (32 bytes). */
export function replicaSetKey(ikm: Uint8Array, setId: string): Uint8Array {
  if (ikm.length < 32) throw new RangeError('replica: the key material must be at least 32 bytes');
  return hkdf(sha256, ikm, SALT, enc.encode(`set:${setId}`), 32);
}

/** k_d: the key of one deal holding shard `index`. */
export function replicaDealKey(setKey: Uint8Array, index: number, nonce: string): Uint8Array {
  if (!/^[0-9a-f]{32}$/.test(nonce)) throw new RangeError('replica: the nonce is 16 bytes of hex');
  return hkdf(sha256, setKey, SALT, enc.encode(`deal:${index}:${nonce}`), 32);
}

export function newReplicaNonce(): string {
  return hex(crypto.getRandomValues(new Uint8Array(16)));
}

/** w = block ⊕ keystream; the same call undoes it. `position` is the block's index in the shard. */
export function whitenBlock(block: Uint8Array, dealKey: Uint8Array, position: number): Uint8Array {
  if (!Number.isInteger(position) || position < 0 || position > 0xffffffff) throw new RangeError('replica: block position out of range');
  const nonce = new Uint8Array(12);
  new DataView(nonce.buffer).setUint32(0, position, true);
  return chacha20(dealKey, nonce, block);
}

/** Whitens a shard (its blocks in commitment order) for one deal: the blocks to store and their CIDs. */
export async function whitenShard(blocks: readonly Uint8Array[], dealKey: Uint8Array): Promise<{ blocks: Uint8Array[]; cids: string[] }> {
  const out = blocks.map((b, i) => whitenBlock(b, dealKey, i));
  return { blocks: out, cids: await Promise.all(out.map((b) => cidOf(b))) };
}

/** One deal's whitened copy of a shard: the plain CIDs it stands for, and how to undo its whitening. */
export interface ReplicaSource {
  /** The shard's plain CIDs (erasure.ts shardBlocks), in commitment order. */
  readonly plain: readonly string[];
  readonly record: ReplicaRecord;
  readonly dealKey: Uint8Array;
}

/**
 * Reads plain blocks through the deals' whitened copies: `get(plainCid)` asks `inner` for the block itself first
 * (the owner's node often still has it), then for each whitened copy that stands for it, checks the copy against its
 * CID, undoes the whitening and checks the result against the plain CID. Wrapped by an ErasureBlockstore, any k
 * surviving deals rebuild a lost shard. Writes go to `inner` unchanged.
 */
export class ReplicaBlockstore implements Blockstore {
  private readonly copies = new Map<string, { cid: string; position: number; key: Uint8Array }[]>();

  constructor(private readonly inner: Blockstore, sources: readonly ReplicaSource[] = []) {
    for (const s of sources) this.add(s);
  }

  add(source: ReplicaSource): void {
    if (source.record.v !== 1) throw new RangeError(`unsupported replica record v${String(source.record.v)}`);
    if (source.record.cids.length !== source.plain.length) throw new RangeError('replica: the record and the shard differ in length');
    source.plain.forEach((cid, position) => {
      const list = this.copies.get(cid) ?? [];
      list.push({ cid: source.record.cids[position]!, position, key: source.dealKey });
      this.copies.set(cid, list);
    });
  }

  async get(cid: string): Promise<Uint8Array | undefined> {
    const own = await this.inner.get(cid).catch(() => undefined);
    if (own) return own;
    for (const c of this.copies.get(cid) ?? []) {
      const w = await this.inner.get(c.cid).catch(() => undefined);
      if (!w || (await cidOf(w)) !== c.cid) continue;
      const plain = whitenBlock(w, c.key, c.position);
      if ((await cidOf(plain)) === cid) return plain;
    }
    return undefined;
  }

  put(cid: string, bytes: Uint8Array): Promise<void> { return this.inner.put(cid, bytes); }
  async has(cid: string): Promise<boolean> {
    if (await this.inner.has(cid).catch(() => false)) return true;
    // a whitened copy this store can read back as the plain block counts as holding it, as get() does
    for (const c of this.copies.get(cid) ?? []) if (await this.inner.has(c.cid).catch(() => false)) return true;
    return false;
  }
  delete(cid: string): Promise<void> { return this.inner.delete(cid); }
  keys(): AsyncIterable<string> { return this.inner.keys(); }
}
