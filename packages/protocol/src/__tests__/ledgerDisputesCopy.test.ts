import { describe, expect, it } from 'vitest';
import { RewardLedger, type Dispute } from '../ledger.js';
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

describe('RewardLedger.disputes', () => {
  it('hands out copies, so mutating one cannot quarantine a contribution or lift a quarantine', async () => {
    const { signer, receipts } = await appliedChain();
    const ledger = new RewardLedger();
    expect(await ledger.ingest(receipts, signer)).toBe(1);
    ledger.setScore('c1', { qualityPpm: 1_000_000n, utilityPpm: 1_000_000n });
    expect(ledger.eligible()).toEqual(['c1']);

    // A forged dispute pushed into the handed-out list quarantines nothing.
    (ledger.disputes as Dispute[]).push({ commitment: 'c1', reason: 'forged', at: 1, resolved: 'open' });
    expect(ledger.disputes).toEqual([]);
    expect(ledger.eligible()).toEqual(['c1']);

    const dispute = ledger.dispute('c1', 'bad work', 2000);
    expect(ledger.eligible()).toEqual([]);

    // Rewriting the returned copy, or erasing the handed-out list, lifts nothing.
    dispute.resolved = 'rejected';
    (ledger.disputes as Dispute[]).splice(0, 1);
    expect(ledger.disputes).toEqual([{ commitment: 'c1', reason: 'bad work', at: 2000, resolved: 'open' }]);
    expect(ledger.eligible()).toEqual([]);

    // Resolving through the handed-out copy still works, exactly once.
    ledger.resolve(dispute, 'rejected');
    expect(ledger.eligible()).toEqual(['c1']);
    expect(() => ledger.resolve(dispute, 'upheld')).toThrow(/already resolved/);
    expect(() => ledger.resolve({ commitment: 'c1', reason: 'bad work', at: 2000, resolved: 'open' }, 'upheld')).toThrow(/unknown dispute/);
  });
});
