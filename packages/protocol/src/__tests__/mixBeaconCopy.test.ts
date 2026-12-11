import { describe, expect, it } from 'vitest';
import { mixBeacon } from '../storageProof.js';

describe('mixBeacon', () => {
  it('hands out a copy of the block hash, so mutating the beacon cannot rewrite the caller hash (or the reverse)', async () => {
    const blockHash = new Uint8Array(32).fill(7);
    const beacon = await mixBeacon(blockHash);
    expect(beacon).toEqual(blockHash);
    expect(beacon).not.toBe(blockHash);

    beacon[0] = 99;
    expect(blockHash[0]).toBe(7);
    blockHash[1] = 5;
    expect(beacon[1]).toBe(7);

    // The empty-signature path is the same beacon and equally detached.
    const empty = await mixBeacon(blockHash, new Uint8Array(0));
    empty[1] = 42;
    expect(blockHash[1]).toBe(5);
  });
});
