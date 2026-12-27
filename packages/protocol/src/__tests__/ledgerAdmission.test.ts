import { describe, expect, it } from 'vitest';
import { Identity } from '../identity.js';
import { RewardLedger, verifyBatch, type RewardBatch } from '../ledger.js';
import { isCanonicalCommitment, merkleRoot } from '../merkle.js';
import { receiptHash, type EvidenceReceipt, type ReceiptBody, type ReceiptEvent } from '../receiptChain.js';
import { signObject } from '../signed.js';

const GOOD = '11'.repeat(32);
const MALFORMED = '0g'.repeat(32);

const body = (commitment: string, event: ReceiptEvent, seq: number, prev: string | null): ReceiptBody => ({
  schema: 'receipt_v1', seq, prev, contribution_commitment: commitment,
  consent_policy_hash: '22'.repeat(32), processing_mode: 'controlled',
  model_manifest_hash: '33'.repeat(32), job_id: 'job-1', dataset_root: '44'.repeat(32),
  event_type: event, sample_count_commitment: '55'.repeat(32),
  checkpoint_before: '66'.repeat(32), checkpoint_after: '77'.repeat(32),
  timestamp_start: 1000 + seq, timestamp_end: 1000 + seq, nonce: `nonce-${seq}`,
});

/** One signed chain carrying each commitment through admitted, job_started, applied and evaluated, in order. */
async function chain(op: Identity, commitments: readonly string[]): Promise<EvidenceReceipt[]> {
  const out: EvidenceReceipt[] = [];
  let prev: string | null = null;
  for (const c of commitments) {
    for (const event of ['admitted', 'job_started', 'applied', 'evaluated'] as const) {
      const r = await signObject(op, 'receipt_v1', body(c, event, out.length, prev));
      out.push(r);
      prev = await receiptHash(r);
    }
  }
  return out;
}

describe('commitment spelling at admission', () => {
  it('only 32 bytes of lower-case hex are canonical', () => {
    expect(isCanonicalCommitment(GOOD)).toBe(true);
    expect(isCanonicalCommitment(MALFORMED)).toBe(false);
    expect(isCanonicalCommitment('zz'.repeat(32))).toBe(false);
    expect(isCanonicalCommitment('AB'.repeat(32))).toBe(false);
    expect(isCanonicalCommitment('ab')).toBe(false);
    expect(isCanonicalCommitment('')).toBe(false);
  });

  it('the malformed leaf the check refuses would have collided with the all-zero leaf', async () => {
    const other = '11'.repeat(32);
    expect(await merkleRoot([MALFORMED, other])).toBe(await merkleRoot(['00'.repeat(32), other]));
  });

  it('ingest refuses the malformed candidate alone and admits the rest of the chain', async () => {
    const op = await Identity.fromSeed(new Uint8Array(32).fill(7));
    const l = new RewardLedger({ operators: [op.ghostId] });
    expect(await l.ingest(await chain(op, [MALFORMED, GOOD]), op.ghostId)).toBe(1);
    l.setScore(GOOD, { qualityPpm: 900_000n, utilityPpm: 1_000_000n });
    // The refused candidate never reached E5 in the ledger, so it cannot be scored utility either.
    expect(() => l.setScore(MALFORMED, { qualityPpm: 900_000n, utilityPpm: 1_000_000n })).toThrow(/no E5/);
    expect(l.eligible()).toEqual([GOOD]);
    const batch = await l.computeBatch(1, 1000n, 2000, 60_000);
    expect(batch.allocations.map((a) => a.commitment)).toEqual([GOOD]);
    expect(batch.eligibleRoot).toBe(GOOD);
  });

  it('a batch naming a non-canonical commitment does not verify', async () => {
    const batch: RewardBatch = {
      epoch: 1, budget: 1000n, requested: 1000n, sumAllocations: 1000n,
      eligibleRoot: MALFORMED, policyHash: '88'.repeat(32), challengeEnd: 0,
      allocations: [{ commitment: MALFORMED, amount: 1000n, weight: 1n }], status: 'provisional',
    };
    await expect(verifyBatch(batch, new Map([[MALFORMED, 1n]]))).rejects.toThrow(/non-canonical/);
  });
});
