import { describe, expect, it } from 'vitest';
import { checkReceiptClaim, type ReceiptBody } from '../receiptChain.js';

const body = (event_type: string): ReceiptBody => ({
  schema: 'receipt_v1', seq: 0, prev: null, contribution_commitment: 'c', consent_policy_hash: 'p',
  processing_mode: 'local', model_manifest_hash: null, job_id: null, dataset_root: null,
  event_type, sample_count_commitment: null, checkpoint_before: null, checkpoint_after: null,
  timestamp_start: 0, timestamp_end: 1, nonce: 'n',
} as ReceiptBody);

describe('receipt claim rules', () => {
  it('accepts a known event', () => {
    expect(() => checkReceiptClaim(body('received'))).not.toThrow();
  });

  it('refuses an event type it does not know, including Object.prototype names', () => {
    for (const event of ['bogus', 'toString', 'constructor', '__proto__']) {
      expect(() => checkReceiptClaim(body(event))).toThrow('unknown receipt event');
    }
  });
});
