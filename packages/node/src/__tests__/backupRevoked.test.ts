import { describe, expect, it } from 'vitest';
import { revokedPeersAfter } from '../backup.js';

const doc = { revoked: { d1: { at: 1, peerId: 'peer-a' } } };

describe('the backup node reading who is revoked', () => {
  it('takes the set from a document that reads', async () => {
    expect([...await revokedPeersAfter(async () => doc, new Set(['peer-old']))]).toEqual(['peer-a']);
    expect([...await revokedPeersAfter(async () => ({}), new Set(['peer-a']))]).toEqual([]);
  });

  it('keeps the last known set when the identity document cannot be read', async () => {
    const fail = async (): Promise<never> => { throw new Error('block damaged'); };
    expect([...await revokedPeersAfter(fail, new Set(['peer-a']))]).toEqual(['peer-a']);
    expect([...await revokedPeersAfter(fail, new Set())]).toEqual([]);
  });
});
