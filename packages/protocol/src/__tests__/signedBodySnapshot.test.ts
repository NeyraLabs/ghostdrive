import { describe, expect, it } from 'vitest';
import { Identity } from '../identity.js';
import { signObject, verifyObject } from '../signed.js';

describe('signObject', () => {
  it('snapshots the body, so mutating the caller object cannot rewrite what was signed', async () => {
    const id = await Identity.fromSeed(new Uint8Array(32).fill(7));
    const body = { v: 1, amount: 5, tags: ['a'] };
    const signed = await signObject(id, 'consent_record', body);
    body.amount = 999;
    body.tags.push('b');
    expect(signed.body).toEqual({ v: 1, amount: 5, tags: ['a'] });
    expect(await verifyObject(signed)).toBe(true);
  });
});
