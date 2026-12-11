import { describe, expect, it } from 'vitest';
import { checkReceiptClaim, type ReceiptBody } from '../receiptChain.js';

const body = (schema: string): ReceiptBody => ({
  schema, seq: 0, prev: null, contribution_commitment: 'c', consent_policy_hash: 'p',
  processing_mode: 'local', model_manifest_hash: null, job_id: null, dataset_root: null,
  event_type: 'received', sample_count_commitment: null, checkpoint_before: null, checkpoint_after: null,
  timestamp_start: 0, timestamp_end: 1, nonce: 'n',
} as ReceiptBody);

describe('receipt claim rules', () => {
  it('refuses a body whose schema is not receipt_v1', () => {
    expect(() => checkReceiptClaim(body('receipt_v1'))).not.toThrow();
    for (const schema of ['receipt_v2', 'bogus', '']) {
      expect(() => checkReceiptClaim(body(schema))).toThrow(/not a receipt_v1 body/);
    }
  });
});
