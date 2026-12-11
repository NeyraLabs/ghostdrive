import { describe, expect, it } from 'vitest';
import { RewardLedger } from '../ledger.js';
import { Identity } from '../identity.js';
import { receiptHash, type EvidenceReceipt, type ReceiptBody, type ReceiptEvent } from '../receiptChain.js';
import { signObject } from '../signed.js';

/** A verified admitted → job_started → applied chain for commitment `c1`, job starting at `startedAt`. */
async function appliedChain(startedAt = 1000): Promise<{ signer: string; receipts: EvidenceReceipt[] }> {
  const op = await Identity.fromSeed(new Uint8Array(32).fill(1));
  const receipts: EvidenceReceipt[] = [];
  let prev: string | null = null;
  const events: ReceiptEvent[] = ['admitted', 'job_started', 'applied'];
  for (const [seq, event_type] of events.entries()) {
    const body: ReceiptBody = {
      schema: 'receipt_v1', seq, prev, contribution_commitment: 'c1', consent_policy_hash: 'p',
      processing_mode: 'controlled', model_manifest_hash: 'm', job_id: 'job1', dataset_root: 'd', event_type,
      sample_count_commitment: event_type === 'applied' ? 's' : null,
      checkpoint_before: event_type === 'applied' ? 'a' : null,
      checkpoint_after: event_type === 'applied' ? 'b' : null,
      timestamp_start: startedAt, timestamp_end: startedAt + 1, nonce: `n${seq}`,
    };
    const receipt = await signObject(op, 'receipt_v1', body);
    receipts.push(receipt);
    prev = await receiptHash(receipt);
  }
  return { signer: op.ghostId, receipts };
}

describe('RewardLedger revokedAt', () => {
  it('snapshots the revocation map, so editing the caller map cannot erase a revocation', async () => {
    const { signer, receipts } = await appliedChain(1000);
    const revokedAt = new Map([['c1', 500]]);
    const ledger = new RewardLedger({ revokedAt });

    // Erasing (or backdating past the job start) after construction changes nothing.
    revokedAt.delete('c1');
    revokedAt.set('c1', 999_999);

    expect(await ledger.ingest(receipts, signer)).toBe(0);
    expect(ledger.consentViolations).toEqual([
      { commitment: 'c1', operator: signer, job: 'job1', startedAt: 1000, revokedAt: 500 },
    ]);
  });
});
