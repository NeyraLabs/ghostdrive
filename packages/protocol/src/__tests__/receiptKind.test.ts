import { describe, expect, it } from 'vitest';
import { Identity } from '../identity.js';
import { verifyReceiptChain, type ReceiptBody } from '../receiptChain.js';
import { signObject } from '../signed.js';

const body: ReceiptBody = {
  schema: 'receipt_v1', seq: 0, prev: null, contribution_commitment: 'c', consent_policy_hash: 'p',
  processing_mode: 'local', model_manifest_hash: null, job_id: null, dataset_root: null,
  event_type: 'received', sample_count_commitment: null, checkpoint_before: null, checkpoint_after: null,
  timestamp_start: 0, timestamp_end: 1, nonce: 'n1',
};

describe('verifyReceiptChain', () => {
  it('refuses a signed object of another kind carrying a receipt body', async () => {
    const id = await Identity.fromSeed(new Uint8Array(32).fill(9));
    const wrongKind = await signObject(id, 'consent_grant', body);
    const report = await verifyReceiptChain([wrongKind as never], id.ghostId);
    expect(report.ok).toBe(false);
    expect(report.problems.join(' ')).toMatch(/not a receipt_v1/);
    const receipt = await signObject(id, 'receipt_v1', body);
    expect((await verifyReceiptChain([receipt], id.ghostId)).ok).toBe(true);
  });
});
