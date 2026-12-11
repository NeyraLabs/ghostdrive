import { describe, expect, it } from 'vitest';
import { Identity } from '../identity.js';
import { verifyReceiptChain, type ReceiptBody } from '../receiptChain.js';
import { signObject } from '../signed.js';

const body = (contribution_commitment: string): ReceiptBody => ({
  schema: 'receipt_v1', seq: 0, prev: null, contribution_commitment, consent_policy_hash: 'p',
  processing_mode: 'local', model_manifest_hash: null, job_id: null, dataset_root: null,
  event_type: 'received', sample_count_commitment: null, checkpoint_before: null, checkpoint_after: null,
  timestamp_start: 0, timestamp_end: 1, nonce: 'n1',
});

describe('verifyReceiptChain levels', () => {
  it('keeps a level for commitments named after Object.prototype members', async () => {
    const id = await Identity.fromSeed(new Uint8Array(32).fill(11));
    for (const commitment of ['__proto__', 'constructor']) {
      const receipt = await signObject(id, 'receipt_v1', body(commitment));
      const report = await verifyReceiptChain([receipt], id.ghostId);
      expect(report.ok).toBe(true);
      expect(Object.hasOwn(report.levels, commitment)).toBe(true);
      expect(report.levels[commitment]).toBe(0);
    }
  });
});
