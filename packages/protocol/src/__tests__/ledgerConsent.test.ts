import { describe, expect, it } from 'vitest';
import { Identity } from '../identity.js';
import { RewardLedger } from '../ledger.js';
import { receiptHash, type EvidenceReceipt, type ReceiptBody } from '../receiptChain.js';
import { signObject } from '../signed.js';

const base: ReceiptBody = {
  schema: 'receipt_v1', seq: 0, prev: null, contribution_commitment: 'a|b', consent_policy_hash: 'p',
  processing_mode: 'local', model_manifest_hash: null, job_id: null, dataset_root: null,
  event_type: 'admitted', sample_count_commitment: null, checkpoint_before: null, checkpoint_after: null,
  timestamp_start: 0, timestamp_end: 1, nonce: 'n0',
};

async function chain(id: Identity, bodies: Partial<ReceiptBody>[]): Promise<EvidenceReceipt[]> {
  const out: EvidenceReceipt[] = [];
  let prev: string | null = null;
  for (const [i, over] of bodies.entries()) {
    const r = await signObject(id, 'receipt_v1', { ...base, seq: i, prev, nonce: `n${i}`, ...over });
    out.push(r);
    prev = await receiptHash(r);
  }
  return out;
}

const job = { model_manifest_hash: 'm', dataset_root: 'd' };
const applied = { ...job, event_type: 'applied' as const, sample_count_commitment: 's', checkpoint_before: 'x', checkpoint_after: 'y' };

describe('RewardLedger consent revocation', () => {
  it('a colliding commitment/job pair cannot backdate a post-revocation start', async () => {
    const id = await Identity.fromSeed(new Uint8Array(32).fill(7));
    // 'a|b' in job 'c' starts at 200, after its grant was revoked at 100; a later start for
    // 'a' in job 'b|c' at 0 spells the same '|'-joined key and used to overwrite it.
    const receipts = await chain(id, [
      {},
      { contribution_commitment: 'a' },
      { ...job, event_type: 'job_started', job_id: 'c', timestamp_start: 200, timestamp_end: 201 },
      { ...applied, job_id: 'c', timestamp_start: 200, timestamp_end: 201 },
      { ...job, event_type: 'job_started', contribution_commitment: 'a', job_id: 'b|c', timestamp_start: 0, timestamp_end: 1 },
    ]);
    const ledger = new RewardLedger({ revokedAt: new Map([['a|b', 100]]) });
    expect(await ledger.ingest(receipts, id.ghostId)).toBe(0);
    expect(ledger.consentViolations).toHaveLength(1);
    expect(ledger.consentViolations[0]).toMatchObject({ commitment: 'a|b', job: 'c', startedAt: 200, revokedAt: 100 });
  });

  it('a backdated duplicate job_started cannot rewrite the start that applied', async () => {
    const id = await Identity.fromSeed(new Uint8Array(32).fill(7));
    const receipts = await chain(id, [
      { contribution_commitment: 'x' },
      { ...job, event_type: 'job_started', contribution_commitment: 'x', job_id: 'j', timestamp_start: 200, timestamp_end: 201 },
      { ...applied, contribution_commitment: 'x', job_id: 'j', timestamp_start: 200, timestamp_end: 201 },
      { ...job, event_type: 'job_started', contribution_commitment: 'x', job_id: 'j', timestamp_start: 0, timestamp_end: 1 },
    ]);
    const ledger = new RewardLedger({ revokedAt: new Map([['x', 100]]) });
    expect(await ledger.ingest(receipts, id.ghostId)).toBe(0);
    expect(ledger.consentViolations).toHaveLength(1);
  });

  it('a job that started before the revocation still earns', async () => {
    const id = await Identity.fromSeed(new Uint8Array(32).fill(7));
    const receipts = await chain(id, [
      { contribution_commitment: 'x' },
      { ...job, event_type: 'job_started', contribution_commitment: 'x', job_id: 'j', timestamp_start: 50, timestamp_end: 51 },
      { ...applied, contribution_commitment: 'x', job_id: 'j', timestamp_start: 50, timestamp_end: 51 },
    ]);
    const ledger = new RewardLedger({ revokedAt: new Map([['x', 100]]) });
    expect(await ledger.ingest(receipts, id.ghostId)).toBe(1);
    expect(ledger.consentViolations).toHaveLength(0);
  });
});
