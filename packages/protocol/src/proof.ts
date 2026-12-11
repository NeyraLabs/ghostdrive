/**
 * Proof of storage over ciphertext blocks.
 *
 * Because blocks are opaque ciphertext addressed by their own hash, *any* node that holds a block can
 * answer a challenge and *any* node that holds the same block can verify it — no keys involved.
 * The nonce forces the prover to hash the bytes now, not to replay a cached digest.
 */

import { bytesEqual, parseCID, sha256, toHex } from './cid.js';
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
  const length = blockSize === undefined ? sampleLength : Math.max(1, Math.min(sampleLength, blockSize));
  const maxOffset = blockSize === undefined ? 0 : Math.max(0, blockSize - length);
  const r = randomBytes(4);
  const rand = ((r[0] as number) << 24 | (r[1] as number) << 16 | (r[2] as number) << 8 | (r[3] as number)) >>> 0;
  const offset = maxOffset === 0 ? 0 : rand % (maxOffset + 1);
  return { cid, nonce: toHex(randomBytes(16)), offset, length, issuedAt: Date.now() };
}

async function proofDigest(block: Uint8Array, challenge: StorageChallenge): Promise<Uint8Array> {
  const end = Math.min(block.length, challenge.offset + challenge.length);
  const sample = block.subarray(Math.min(challenge.offset, block.length), end);
  const nonce = new Uint8Array(challenge.nonce.match(/.{2}/g)?.map((h) => parseInt(h, 16)) ?? []);
  return sha256(concat(sample, nonce));
}

/** Prover side. Returns undefined when the block is not held. */
export async function answerChallenge(store: Blockstore, challenge: StorageChallenge): Promise<StorageProof | undefined> {
  const block = await store.get(challenge.cid);
  if (block === undefined) return undefined;
  return { cid: challenge.cid, nonce: challenge.nonce, digest: toHex(await proofDigest(block, challenge)) };
}

/** Verifier side. Requires the verifier to hold the block too. */
export async function verifyProof(store: Blockstore, challenge: StorageChallenge, proof: StorageProof): Promise<boolean> {
  if (proof.cid !== challenge.cid || proof.nonce !== challenge.nonce) return false;
  if (!/^[0-9a-f]{64}$/.test(proof.digest)) return false;
  const block = await store.get(challenge.cid);
  if (block === undefined) return false;
  const expected = await proofDigest(block, challenge);
  const got = new Uint8Array(proof.digest.match(/.{2}/g)?.map((h) => parseInt(h, 16)) ?? []);
  return bytesEqual(expected, got);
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
