import { describe, expect, it } from 'vitest';
import { isRendezvousRequest, MAX_BLOB_BYTES } from './rendezvous.js';

const key = 'abcdefghij0123456789';
const request = (blob: string) => ({ v: 1, key, want: true, register: { blob, addrs: [] } });

describe('rendezvous registration blob cap', () => {
  it('accepts the longest base64url spelling of a MAX_BLOB_BYTES blob', () => {
    const longest = Math.ceil((MAX_BLOB_BYTES * 4) / 3);
    expect(isRendezvousRequest(request('A'.repeat(longest)))).toBe(true);
  });

  it('refuses a blob that decodes past MAX_BLOB_BYTES', () => {
    const longest = Math.ceil((MAX_BLOB_BYTES * 4) / 3);
    expect(isRendezvousRequest(request('A'.repeat(longest + 1)))).toBe(false);
    expect(isRendezvousRequest(request('A'.repeat(50_000)))).toBe(false);
  });
});
