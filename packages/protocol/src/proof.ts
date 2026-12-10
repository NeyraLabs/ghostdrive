/**
 * Proof of storage over ciphertext blocks.
 *
 * Because blocks are opaque ciphertext addressed by their own hash, *any* node that holds a block can
 * answer a challenge and *any* node that holds the same block can verify it — no keys involved.
 * The nonce forces the prover to hash the bytes now, not to replay a cached digest.
 */

import { bytesEqual, fromHex, parseCID, sha256, toHex } from './cid.js';
import { concat, randomBytes } from './crypto.js';
import type { Blockstore } from './blockstore.js';

export interface StorageChallenge {
  readonly cid: string;
  /** hex, 16 bytes */
  readonly nonce: string;
  readonly offset: number;
  readonly length: number;
  readonly issuedAt: number;
}

export interface StorageProof {
  readonly cid: string;
  readonly nonce: string;
  /** hex sha-256( block[offset, offset+length) ‖ nonce ) */
  readonly digest: string;
}

export function createChallenge(cid: string, blockSize?: number, sampleLength = 4096): StorageChallenge {
  parseCID(cid);
  if (blockSize !== undefined && (!Number.isSafeInteger(blockSize) || blockSize < 1)) throw new RangeError(`block size ${blockSize} out of range`);
  if (!Number.isSafeInteger(sampleLength) || sampleLength < 1) throw new RangeError(`sample length ${sampleLength} out of range`);
  const length = blockSize === undefined ? sampleLength : Math.max(1, Math.min(sampleLength, blockSize));
  const maxOffset = blockSize === undefined ? 0 : Math.max(0, blockSize - length);
  const r = randomBytes(4);
  const rand = ((r[0] as number) << 24 | (r[1] as number) << 16 | (r[2] as number) << 8 | (r[3] as number)) >>> 0;
  const offset = maxOffset === 0 ? 0 : rand % (maxOffset + 1);
  return { cid, nonce: toHex(randomBytes(16)), offset, length, issuedAt: Date.now() };
}

const NONCE_HEX = /^[0-9a-f]{32}$/;
const DIGEST_HEX = /^[0-9a-f]{64}$/;

/**
 * The digest of a challenge's sample, or undefined when the challenge names no sample of this block: a
 * malformed nonce, or an offset/length that is not a non-empty range starting inside the block. An empty
 * sample would digest to sha256(nonce) alone, which anyone can forge without holding the block, so it
 * must never answer or verify. A length running past the block's end still clamps, as createChallenge
 * without a block size relies on.
 */
async function proofDigest(block: Uint8Array, challenge: StorageChallenge): Promise<Uint8Array | undefined> {
  if (!NONCE_HEX.test(challenge.nonce)) return undefined;
  if (!Number.isSafeInteger(challenge.offset) || !Number.isSafeInteger(challenge.length)) return undefined;
  if (challenge.offset < 0 || challenge.offset >= block.length || challenge.length < 1) return undefined;
  const sample = block.subarray(challenge.offset, Math.min(block.length, challenge.offset + challenge.length));
  return sha256(concat(sample, fromHex(challenge.nonce)));
}

/** Prover side. Returns undefined when the block is not held. */
export async function answerChallenge(store: Blockstore, challenge: StorageChallenge): Promise<StorageProof | undefined> {
  const block = await store.get(challenge.cid);
  if (block === undefined) return undefined;
  const digest = await proofDigest(block, challenge);
  if (digest === undefined) return undefined;
  return { cid: challenge.cid, nonce: challenge.nonce, digest: toHex(digest) };
}

/** Verifier side. Requires the verifier to hold the block too. */
export async function verifyProof(store: Blockstore, challenge: StorageChallenge, proof: StorageProof): Promise<boolean> {
  if (proof.cid !== challenge.cid || proof.nonce !== challenge.nonce) return false;
  const block = await store.get(challenge.cid);
  if (block === undefined) return false;
  if (!DIGEST_HEX.test(proof.digest)) return false;
  const expected = await proofDigest(block, challenge);
  if (expected === undefined) return false;
  return bytesEqual(expected, fromHex(proof.digest));
}

export interface AuditResult {
  readonly sampled: number;
  readonly passed: number;
  readonly failed: readonly string[];
}

/** Self-audit: challenge a random sample of locally held blocks against themselves (detects silent corruption). */
export async function selfAudit(store: Blockstore, sampleSize = 32): Promise<AuditResult> {
  const all: string[] = [];
  for await (const cid of store.keys()) all.push(cid);
  for (let i = all.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [all[i], all[j]] = [all[j] as string, all[i] as string];
  }
  const sample = all.slice(0, sampleSize);
  const failed: string[] = [];
  for (const cid of sample) {
    try {
      const challenge = createChallenge(cid);
      const proof = await answerChallenge(store, challenge);
      if (!proof || !(await verifyProof(store, challenge, proof))) failed.push(cid);
    } catch {
      failed.push(cid);
    }
  }
  return { sampled: sample.length, passed: sample.length - failed.length, failed };
}
