/**
 * Delegated repair (contracts/RepairVault.sol): a pin keeps being repaired while its owner is away.
 *
 * The owner, while online, funds a RepairVault budget for one pinned file and gives each delegate a repair ticket,
 * signed with its Ghost ID. The ticket says what the delegate needs to rebuild a lost shard and place it again: the
 * file's erasure layout (CIDs of ciphertext only, never a key), the deal that holds each shard, the deal terms, the
 * vault budget and when it ends. The money side is the vault's: a forged or stale ticket can spend nothing, because
 * the vault itself checks the delegate, the shard (its root is committed in `rootsHash`), the caps and the expiry.
 *
 * Three states, kept apart:
 *   host-failed   a shard's deal failed: the owner's keeper replaces it, or after a grace period a delegate does;
 *   owner-away    the owner did not repair in time but the budget is funded and unexpired: delegates repair,
 *                 nothing is removed;
 *   exited        the owner declared an exit (RepairVault.exit): no new repairs; deals already open run to their end.
 * A surviving copy is never deleted to keep "all or nothing".
 *
 * rootsHash: leaf = sha256(0x02 ‖ tag ‖ uint32 index, big-endian), node = sha256(0x01 ‖ min ‖ max) over byte-wise
 * sorted pairs, an odd last node is promoted. The vault verifies the same. tag = the shard's storage root; with unique
 * replicas (replicas.ts: every deal stores its own whitened copy, under a new root) tag = the shard's segment count as
 * 32 bytes (`segmentTag`), since the vault cannot check a whitened root on chain. Such a ticket carries k_set, the
 * whitening key path (replicas.ts), so a delegate can read the other deals' copies and whiten its rebuild: it unlocks
 * no content, the blocks stay ciphertext of the file key.
 */

import { fromHex, sha256, toHex } from './cid.js';
import type { ErasureLayout } from './erasure.js';
import type { ReplicaRecord } from './replicas.js';
import type { Signer } from './identity.js';
import { signObject, verifyObject, type Json } from './signed.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bucketSegments } from './unlinkable.js';

/** How long the owner's own keeper has to replace a failed shard before delegates step in. */
export const REPAIR_GRACE_MS = 6 * 3_600_000;
/** Hot pins fail a dead provider's deal 12–18 h after its last proof (6 h epochs), so delegates wait less on top. */
export const REPAIR_GRACE_HOT_MS = 2 * 3_600_000;
/** Each next delegate in a shard's order waits this much longer, so two of them rarely race (the vault refuses the second). */
export const REPAIR_STAGGER_MS = 30 * 60_000;
export const MAX_REPAIR_DELEGATES = 16;

export type CustodyState = 'healthy' | 'host-failed' | 'owner-away' | 'exited' | 'expired';

export interface RepairShard {
  readonly index: number;
  /** The shard's storage root (hex, no 0x), the one its deals commit to. */
  readonly root: string;
  readonly segmentCount: number;
  /** The deal holding the shard when the ticket was issued, and its provider (wallet and endpoint). */
  readonly dealId: string | null;
  readonly provider?: string | null;
  readonly endpoint?: string | null;
  /** The deal's whitened copy (replicas.ts), with unique replicas. */
  readonly replica?: ReplicaRecord;
}

export interface RepairTicketBody {
  readonly v: 1;
  readonly chainId: number;
  readonly escrow: string;
  readonly registry: string;
  readonly vault: string;
  readonly budgetId: string;
  /** The owner's wallet (the vault budget's owner). */
  readonly owner: string;
  readonly setId: string;
  readonly name: string;
  readonly layout: ErasureLayout;
  readonly shards: readonly RepairShard[];
  readonly terms: { readonly epochs: string; readonly epochBlocks: string; readonly pricePerGiBEpoch: string; readonly stake: string; readonly challenges: number; readonly token: string };
  readonly allowProviders?: readonly string[];
  /** Unique replicas: the shards' `root` is their `segmentTag`, and k_set (hex), the whitening key path, rides along. */
  readonly uniqueReplicas?: boolean;
  /**
   * An unlinkable pin (unlinkable.ts): every shard's tree is padded with zeros to a segment bucket, so a delegate's
   * rebuild must pad the same way or its segment count and root will not match the ticket's. Tickets issued before
   * this field carry no flag; `ticketPadsShards` reads it from the shards' bucket-sized segment counts.
   */
  readonly unlinkable?: boolean;
  readonly replicaKey?: string;
  readonly rootsHash: string;
  /** Delegate wallets, lower-case, in the order the vault was told. */
  readonly delegates: readonly string[];
  /** Unix seconds: the vault budget's end. */
  readonly expiresAt: number;
  readonly graceMs: number;
  readonly issuedAt: number;
}

export interface SignedRepairTicket { readonly kind: 'repair_ticket'; readonly body: RepairTicketBody; readonly signer: string; readonly sig: string }

const u32 = (n: number): Uint8Array => new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const less = (a: Uint8Array, b: Uint8Array): boolean => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
};
const strip = (h: string): string => h.replace(/^0x/i, '').toLowerCase();

/** The leaf tag of a unique-replica shard: its segment count as 32 bytes (hex, no 0x), which whitening keeps. */
export const segmentTag = (segmentCount: number | bigint): string => {
  const n = BigInt(segmentCount);
  // A count outside uint256 has no 32-byte tag: -1 would spell '000…00-1', past 2^256 a longer string.
  if (n < 0n || n >= 2n ** 256n) throw new RangeError('segment count must fit in uint256');
  return n.toString(16).padStart(64, '0');
};

/**
 * Whether a delegate pads its rebuilds (an unlinkable pin): the ticket says so, or, for a ticket issued before the flag,
 * every shard's segment count is already a bucket. That reading is exact: a shard whose count is a bucket gets no
 * padding either way, so treating it as padded changes nothing, and one count off the ladder means a plain pin.
 */
export function ticketPadsShards(body: Pick<RepairTicketBody, 'unlinkable' | 'shards'>): boolean {
  if (body.unlinkable !== undefined) return body.unlinkable === true;
  // never throws: a count that is not a positive safe integer is no bucket (verifyRepairTicket refuses such tickets)
  return body.shards.length > 0 && body.shards.every((s) => Number.isSafeInteger(s.segmentCount) && s.segmentCount > 0 && bucketSegments(s.segmentCount) === s.segmentCount);
}

/**
 * The vault's budget id for an owner wallet and a pin (RepairVault.budgetId(owner, keccak256(utf8(setId))) =
 * keccak256(abi.encode(owner, setIdHash))), computed offline so a ticket's budget is tied to the owner it names.
 */
export function repairBudgetId(owner: string, setId: string): string {
  const addr = fromHex(strip(owner));
  const word = new Uint8Array(64);
  word.set(addr, 32 - addr.length);
  word.set(keccak_256(new TextEncoder().encode(setId)), 32);
  return toHex(keccak_256(word));
}

const isInt = (x: unknown, min = 0): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= min;
const isUint = (x: unknown): boolean => typeof x === 'string' && /^\d{1,30}$/.test(x);
const isHex = (x: unknown, bytes: number): boolean => typeof x === 'string' && new RegExp(`^(0x)?[0-9a-fA-F]{${bytes * 2}}$`).test(x);

/** Every field a delegate computes with is well formed: no number that would throw or overflow, no address that is not one. */
function wellFormed(b: RepairTicketBody): boolean {
  if (!isInt(b.chainId, 1) || !isInt(b.expiresAt, 1) || !isInt(b.graceMs) || !isInt(b.issuedAt)) return false;
  for (const a of [b.escrow, b.registry, b.vault, b.owner]) if (!isHex(a, 20)) return false;
  if (!isHex(b.budgetId, 32) || !isHex(b.rootsHash, 32) || typeof b.setId !== 'string' || typeof b.name !== 'string') return false;
  if (!b.delegates.every((d) => isHex(d, 20))) return false;
  const t = b.terms;
  if (!t || !isUint(t.epochs) || !isUint(t.epochBlocks) || !isUint(t.pricePerGiBEpoch) || !isUint(t.stake) || !isInt(t.challenges, 1) || t.challenges > 255 || !isHex(t.token, 20)) return false;
  if (b.unlinkable !== undefined && typeof b.unlinkable !== 'boolean') return false;
  const seen = new Set<number>();
  for (const s of b.shards) {
    if (!isInt(s.index) || s.index > 0xff_ff_ff_ff || seen.has(s.index) || !isInt(s.segmentCount, 1) || !isHex(s.root, 32)) return false;
    if (s.dealId !== null && !isUint(s.dealId)) return false;
    seen.add(s.index);
  }
  return true;
}

export async function repairLeaf(root: string, index: number): Promise<Uint8Array> {
  // The leaf packs the index as uint32: 2^32 would wrap onto shard 0's leaf, -1 onto 2^32-1's.
  if (!Number.isInteger(index) || index < 0 || index > 0xff_ff_ff_ff) throw new RangeError('shard index must fit in uint32');
  const r = fromHex(strip(root));
  if (r.length !== 32) throw new Error('a shard root is 32 bytes');
  return sha256(cat(new Uint8Array([0x02]), r, u32(index)));
}

const node = async (a: Uint8Array, b: Uint8Array): Promise<Uint8Array> =>
  sha256(cat(new Uint8Array([0x01]), ...(less(a, b) ? [a, b] : [b, a])));

/** The Merkle levels over the shards' leaves, bottom first. */
async function levels(shards: readonly Pick<RepairShard, 'root' | 'index'>[]): Promise<Uint8Array[][]> {
  if (shards.length === 0) throw new Error('no shards');
  const out: Uint8Array[][] = [await Promise.all(shards.map((s) => repairLeaf(s.root, s.index)))];
  while (out.at(-1)!.length > 1) {
    const prev = out.at(-1)!;
    const next: Uint8Array[] = [];
    for (let i = 0; i < prev.length; i += 2) next.push(i + 1 < prev.length ? await node(prev[i]!, prev[i + 1]!) : prev[i]!);
    out.push(next);
  }
  return out;
}

/** The `rootsHash` a RepairVault budget commits to (hex, no 0x). */
export async function repairRootsHash(shards: readonly Pick<RepairShard, 'root' | 'index'>[]): Promise<string> {
  return toHex((await levels(shards)).at(-1)![0]!);
}

/** The sibling path the vault needs to accept shard `index` (hex, no 0x). */
export async function repairProof(shards: readonly Pick<RepairShard, 'root' | 'index'>[], index: number): Promise<string[]> {
  let at = shards.findIndex((s) => s.index === index);
  if (at < 0) throw new Error(`shard ${index} is not in the set`);
  const proof: string[] = [];
  for (const level of (await levels(shards)).slice(0, -1)) {
    const sib = at ^ 1;
    if (sib < level.length) proof.push(toHex(level[sib]!));
    at >>= 1;
  }
  return proof;
}

export async function verifyRepairProof(rootsHash: string, root: string, index: number, proof: readonly string[]): Promise<boolean> {
  try {
    let h = await repairLeaf(root, index);
    for (const s of proof) {
      const sib = fromHex(strip(s));
      if (sib.length !== 32) return false;
      h = await node(h, sib);
    }
    return toHex(h) === strip(rootsHash);
  } catch { return false; }
}

export async function signRepairTicket(id: Signer, body: RepairTicketBody): Promise<SignedRepairTicket> {
  return await signObject(id, 'repair_ticket', body as unknown as { readonly [k: string]: Json }) as unknown as SignedRepairTicket;
}

/**
 * A ticket that is well formed, signed by its signer, unexpired at `now` (ms), whose shards match its rootsHash and
 * which names `delegate` (when given). The vault re-checks everything that moves money.
 */
export async function verifyRepairTicket(x: unknown, opts: { now?: number; delegate?: string } = {}): Promise<SignedRepairTicket | null> {
  const t = x as SignedRepairTicket | null;
  if (!t || t.kind !== 'repair_ticket' || typeof t.signer !== 'string' || typeof t.sig !== 'string') return null;
  const b = t.body;
  if (!b || b.v !== 1 || !Array.isArray(b.shards) || b.shards.length === 0 || !Array.isArray(b.delegates)) return null;
  if (b.delegates.length === 0 || b.delegates.length > MAX_REPAIR_DELEGATES) return null;
  if (typeof b.expiresAt !== 'number' || b.expiresAt * 1000 <= (opts.now ?? Date.now())) return null;
  if (opts.delegate && !b.delegates.includes(opts.delegate.toLowerCase())) return null;
  if (!wellFormed(b)) return null;
  // The Ghost ID that signed cannot be tied to the owner's wallet offline (Ed25519 vs secp256k1). What binds a ticket
  // to its owner is the budget: its id derives from the owner's wallet and the pin, and the vault checks every repair
  // against the rootsHash and caps the owner set on chain, so a stranger's ticket can only repair that owner's file
  // within that owner's budget. Delegates also read the budget from the chain before keeping a ticket (RepairWatcher).
  if (strip(b.budgetId) !== repairBudgetId(b.owner, b.setId)) return null;
  if (!(await verifyObject(t as never))) return null;
  try { if ((await repairRootsHash(b.shards)) !== strip(b.rootsHash)) return null; } catch { return null; }
  return t;
}

/**
 * Where `delegate` stands in shard `index`'s repair order: the delegate list rotated by the shard index, so the work
 * spreads over delegates. -1 when it is not a delegate.
 */
export function repairRank(delegates: readonly string[], delegate: string, index: number): number {
  const at = delegates.indexOf(delegate.toLowerCase());
  if (at < 0) return -1;
  const n = delegates.length;
  return (at - (index % n) + n) % n;
}

/** How long after a shard's deal failed `delegate` waits before repairing it itself. */
export function repairWaitMs(t: RepairTicketBody, delegate: string, index: number): number {
  const rank = repairRank(t.delegates, delegate, index);
  return rank < 0 ? Infinity : t.graceMs + rank * REPAIR_STAGGER_MS;
}

/** Which of the three states a pin is in, from what the chain says. */
export function custodyOf(s: { exited: boolean; expiresAt: number; anyShardFailed: boolean; ownerLate: boolean }, nowMs = Date.now()): CustodyState {
  if (s.exited) return 'exited';
  if (s.expiresAt * 1000 <= nowMs) return 'expired';
  if (!s.anyShardFailed) return 'healthy';
  return s.ownerLate ? 'owner-away' : 'host-failed';
}
