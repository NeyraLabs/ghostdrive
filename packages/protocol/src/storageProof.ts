/**
 * Publicly verifiable proofs of storage over ciphertext blocks (construction as in Sia).
 *
 * A pinning deal commits to a STORAGE ROOT: a Merkle tree over fixed 1 KiB segments of the deal's blocks, in
 * order. Anyone who knows only (root, segmentCount) can check a proof; no keys, no blocks, no trust.
 *
 *   leaf(s)      = SHA-256(0x00 ‖ segment)            segment = 1024 bytes, last one of a block zero-padded
 *   node(l, r)   = SHA-256(0x01 ‖ l ‖ r)              domain separation stops leaf/node confusion
 *   odd level    → the last node is promoted unchanged (never duplicated)
 *   challenge j  = SHA-256(beacon ‖ dealId ‖ epoch ‖ j) mod segmentCount,   j < challenges (set per deal)
 *                  beacon: 32 bytes unknown before the epoch starts: SHA-256 of the drand quicknet round's signature
 *                  in StorageEscrow deployments that enable drand, else (dev chains) the epoch-start block hash
 *                  (see mixBeacon)
 *   soundness    a provider missing a fraction f of segments passes an epoch with probability (1-f)^challenges
 *   proof        = the segment + one sibling hash per level where the node has a sibling
 *
 * The same rules are implemented in packages/contracts/contracts/StorageEscrow.sol; the cross-check test proves
 * that proofs built here verify on-chain.
 */
import { bytesEqual, sha256, toHex, fromHex } from './cid.js';

export const SEGMENT_SIZE = 1024;
/** Bounds enforced by StorageEscrow.createDeal. */
export const MIN_CHALLENGES = 2;
export const MAX_CHALLENGES = 64;
/** Default for new deals: f = 10% missing passes an epoch with probability 0.9^32 ≈ 3.4%. */
export const DEFAULT_CHALLENGES = 32;

function checkChallenges(challenges: number): void {
  if (!Number.isInteger(challenges) || challenges < MIN_CHALLENGES || challenges > MAX_CHALLENGES) {
    throw new RangeError(`challenges must be an integer in [${MIN_CHALLENGES}, ${MAX_CHALLENGES}]`);
  }
}

const LEAF = 0x00;
const NODE = 0x01;

async function hashLeaf(segment: Uint8Array): Promise<Uint8Array> {
  const buf = new Uint8Array(1 + SEGMENT_SIZE);
  buf[0] = LEAF;
  buf.set(segment.subarray(0, SEGMENT_SIZE), 1);
  return sha256(buf);
}

async function hashNode(left: Uint8Array, right: Uint8Array): Promise<Uint8Array> {
  const buf = new Uint8Array(65);
  buf[0] = NODE;
  buf.set(left, 1);
  buf.set(right, 33);
  return sha256(buf);
}

/** Split blocks into 1 KiB segments; each block starts a new segment and its last one is zero-padded. */
export function segmentsOf(blocks: readonly Uint8Array[]): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const block of blocks) {
    if (block.length === 0) { out.push(new Uint8Array(SEGMENT_SIZE)); continue; }
    for (let o = 0; o < block.length; o += SEGMENT_SIZE) {
      const seg = new Uint8Array(SEGMENT_SIZE);
      seg.set(block.subarray(o, Math.min(o + SEGMENT_SIZE, block.length)));
      out.push(seg);
    }
  }
  return out;
}

/** All tree levels, leaves first. Kept by a provider so answering a challenge costs no re-hashing. */
export class StorageTree {
  private constructor(readonly levels: Uint8Array[][], private readonly segments: Uint8Array[]) {}

  static async build(blocks: readonly Uint8Array[]): Promise<StorageTree> {
    const segments = segmentsOf(blocks);
    if (segments.length === 0) throw new RangeError('a storage tree needs at least one block');
    let level = await Promise.all(segments.map(hashLeaf));
    const levels = [level];
    while (level.length > 1) {
      const next: Uint8Array[] = [];
      for (let i = 0; i < level.length; i += 2) {
        const l = level[i] as Uint8Array;
        const r = level[i + 1];
        next.push(r ? await hashNode(l, r) : l);
      }
      level = next;
      levels.push(level);
    }
    return new StorageTree(levels, segments);
  }

  get root(): Uint8Array { return (this.levels[this.levels.length - 1] as Uint8Array[])[0] as Uint8Array; }
  get segmentCount(): number { return (this.levels[0] as Uint8Array[]).length; }

  /** Public commitment a deal stores: hex root + segment count. */
  commitment(): StorageCommitment {
    return { root: toHex(this.root), segmentCount: this.segmentCount, segmentSize: SEGMENT_SIZE };
  }

  prove(index: number): SegmentProof {
    if (!Number.isInteger(index) || index < 0 || index >= this.segmentCount) throw new RangeError(`segment ${index} out of range`);
    const path: string[] = [];
    let i = index;
    for (let d = 0; d < this.levels.length - 1; d++) {
      const level = this.levels[d] as Uint8Array[];
      const isLastOdd = i === level.length - 1 && level.length % 2 === 1;
      if (!isLastOdd) path.push(toHex(level[i % 2 === 0 ? i + 1 : i - 1] as Uint8Array));
      i = Math.floor(i / 2);
    }
    return { index, segment: toHex(this.segments[index] as Uint8Array), path };
  }
}

export interface StorageCommitment {
  /** hex SHA-256 root */
  readonly root: string;
  readonly segmentCount: number;
  readonly segmentSize: number;
}

export interface SegmentProof {
  readonly index: number;
  /** hex, exactly SEGMENT_SIZE bytes */
  readonly segment: string;
  /** hex sibling hashes, bottom to top, only for levels where the node has a sibling */
  readonly path: readonly string[];
}

/** Verify one segment proof against a public commitment. Needs nothing else. */
export async function verifySegmentProof(c: StorageCommitment, proof: SegmentProof): Promise<boolean> {
  try {
    const n = c.segmentCount;
    if (!Number.isInteger(proof.index) || proof.index < 0 || proof.index >= n) return false;
    const segment = fromHex(proof.segment);
    if (segment.length !== SEGMENT_SIZE) return false;
    let hash = await hashLeaf(segment);
    let i = proof.index;
    let width = n;
    let k = 0;
    while (width > 1) {
      const isLastOdd = i === width - 1 && width % 2 === 1;
      if (!isLastOdd) {
        const sib = proof.path[k++];
        if (sib === undefined) return false;
        const s = fromHex(sib);
        if (s.length !== 32) return false;
        hash = i % 2 === 0 ? await hashNode(hash, s) : await hashNode(s, hash);
      }
      i = Math.floor(i / 2);
      width = Math.ceil(width / 2);
    }
    return k === proof.path.length && bytesEqual(hash, fromHex(c.root));
  } catch {
    return false;
  }
}

function u256be(n: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let v = n;
  for (let i = 31; i >= 0; i--) { out[i] = Number(v & 0xffn); v >>= 8n; }
  return out;
}

function u64be(n: bigint): Uint8Array { return u256be(n).subarray(24); }

/**
 * Challenge index j of an epoch: SHA-256(beacon ‖ uint256 dealId ‖ uint64 epoch ‖ uint8 j) mod segmentCount.
 * Byte layout equals Solidity abi.encodePacked(bytes32, uint256, uint64, uint8).
 */
export async function challengeIndex(beacon: Uint8Array, dealId: bigint, epoch: bigint, j: number, segmentCount: number): Promise<number> {
  if (beacon.length !== 32) throw new RangeError('beacon must be 32 bytes');
  // The packed layout has fixed widths: a value outside them would wrap onto another deal, epoch or challenge
  // (dealId -1 hashes as 2^256-1, j 256 as j 0).
  if (dealId < 0n || dealId >= 2n ** 256n) throw new RangeError('dealId must fit in uint256');
  if (epoch < 0n || epoch >= 2n ** 64n) throw new RangeError('epoch must fit in uint64');
  if (!Number.isInteger(j) || j < 0 || j > 255) throw new RangeError('challenge index j must fit in uint8');
  const buf = new Uint8Array(32 + 32 + 8 + 1);
  buf.set(beacon, 0);
  buf.set(u256be(dealId), 32);
  buf.set(u64be(epoch), 64);
  buf[72] = j & 0xff;
  const h = await sha256(buf);
  let v = 0n;
  for (const b of h) v = (v << 8n) | BigInt(b);
  return Number(v % BigInt(segmentCount));
}

/** drand quicknet (League of Entropy): the source of the beacon StorageEscrow uses for challenges when drand is on. */
export const DRAND_QUICKNET = Object.freeze({
  chainHash: '52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971',
  genesisTime: 1692803367,
  period: 3,
  relays: Object.freeze(['https://api.drand.sh', 'https://api2.drand.sh', 'https://drand.cloudflare.com']),
});

/**
 * Epoch beacon as StorageEscrow.beaconOf computes it: the epoch's start block hash without drand (dev chains),
 * otherwise SHA-256(drandSignature) alone — with drand on, epochs are windows in time and block hashes play no part.
 */
export async function mixBeacon(blockHash: Uint8Array, drandSignature?: Uint8Array): Promise<Uint8Array> {
  if (blockHash.length !== 32) throw new RangeError('block hash must be 32 bytes');
  if (!drandSignature || drandSignature.length === 0) return blockHash;
  return sha256(drandSignature);
}

/** The beacon of an epoch with drand on. */
export const drandBeacon = (drandSignature: Uint8Array): Promise<Uint8Array> => mixBeacon(new Uint8Array(32), drandSignature);

/**
 * Fetches the quicknet signature of `round` from public relays. The bytes are not trusted here: StorageEscrow
 * verifies them on-chain, and a wrong signature only makes the proof transaction revert.
 */
export async function fetchDrandSignature(
  round: bigint | number, opts: { relays?: readonly string[]; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<Uint8Array> {
  const relays = opts.relays ?? DRAND_QUICKNET.relays;
  const fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  let last: unknown = new Error('no relays');
  for (const relay of relays) {
    try {
      const res = await fetchImpl(`${relay.replace(/\/$/, '')}/${DRAND_QUICKNET.chainHash}/public/${round}`, {
        signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
      });
      if (!res.ok) { last = new Error(`${relay}: HTTP ${res.status}`); continue; }
      const body = (await res.json()) as { round?: number; signature?: string };
      if (String(body.round) !== String(round) || !/^[0-9a-f]{96}$/i.test(body.signature ?? '')) {
        last = new Error(`${relay}: malformed beacon`); continue;
      }
      return fromHex(body.signature!);
    } catch (err) {
      last = err;
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

/** Provider side: answer an epoch's challenges. */
export async function answerEpoch(
  tree: StorageTree, beacon: Uint8Array, dealId: bigint, epoch: bigint, challenges = DEFAULT_CHALLENGES,
): Promise<SegmentProof[]> {
  checkChallenges(challenges);
  const out: SegmentProof[] = [];
  for (let j = 0; j < challenges; j++) out.push(tree.prove(await challengeIndex(beacon, dealId, epoch, j, tree.segmentCount)));
  return out;
}

/** Verifier side: check an epoch's answers, including that they answer the right indices. */
export async function verifyEpoch(
  c: StorageCommitment, beacon: Uint8Array, dealId: bigint, epoch: bigint, proofs: readonly SegmentProof[],
  challenges = DEFAULT_CHALLENGES,
): Promise<boolean> {
  checkChallenges(challenges);
  if (proofs.length !== challenges) return false;
  for (let j = 0; j < challenges; j++) {
    const p = proofs[j] as SegmentProof;
    if (p.index !== (await challengeIndex(beacon, dealId, epoch, j, c.segmentCount))) return false;
    if (!(await verifySegmentProof(c, p))) return false;
  }
  return true;
}
