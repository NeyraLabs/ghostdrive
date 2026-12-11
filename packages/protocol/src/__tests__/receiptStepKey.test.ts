import { describe, expect, it } from 'vitest';
import { Identity } from '../identity.js';
import { receiptHash, verifyReceiptChain, type ReceiptBody } from '../receiptChain.js';
import { signObject } from '../signed.js';

const base: ReceiptBody = {
  schema: 'receipt_v1', seq: 0, prev: null, contribution_commitment: 'a', consent_policy_hash: 'p',
  processing_mode: 'local', model_manifest_hash: null, job_id: null, dataset_root: null,
  event_type: 'admitted', sample_count_commitment: null, checkpoint_before: null, checkpoint_after: null,
  timestamp_start: 0, timestamp_end: 1, nonce: 'n0',
};

describe('verifyReceiptChain prerequisites', () => {
  it('a | in a commitment or job id cannot spell another contribution\'s step', async () => {
    const id = await Identity.fromSeed(new Uint8Array(32).fill(7));
    const admitted = await signObject(id, 'receipt_v1', base);
    const started = await signObject(id, 'receipt_v1', {
      ...base, seq: 1, prev: await receiptHash(admitted), event_type: 'job_started' as const,
      job_id: 'b|c', model_manifest_hash: 'm', dataset_root: 'd', nonce: 'n1',
    });
    const prev = await receiptHash(started);
    const applied = (contribution_commitment: string, job_id: string) => signObject(id, 'receipt_v1', {
      ...base, seq: 2, prev, event_type: 'applied' as const, contribution_commitment, job_id,
      model_manifest_hash: 'm', dataset_root: 'd', sample_count_commitment: 's',
      checkpoint_before: 'x', checkpoint_after: 'y', nonce: 'n2',
    });
    // 'a|b' in job 'c' never started; only 'a' in job 'b|c' did
    const report = await verifyReceiptChain([admitted, started, await applied('a|b', 'c')], id.ghostId);
    expect(report.ok).toBe(false);
    expect(report.problems.join(' ')).toMatch(/applied without job_started/);
    // the contribution and job that did start still apply cleanly
    expect((await verifyReceiptChain([admitted, started, await applied('a', 'b|c')], id.ghostId)).ok).toBe(true);
  });
});
