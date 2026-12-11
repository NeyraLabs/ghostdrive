import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { matches, mineSalt } from '../scripts/lib/vanity.ts';

const ZERO = '0x0000000000000000000000000000000000000000' as const;
const HASH = `0x${'00'.repeat(32)}` as const;
const mine = (target: { prefix: string; suffix: string }) =>
  mineSalt({ mode: 'raw', factory: ZERO, sender: ZERO, chainId: 1, initCodeHash: HASH, target, workers: 1 });

describe('vanity target', () => {
  it('matches a target written in either case, as the worker searches it', () => {
    const address = `0xABC${'0'.repeat(34)}369`;
    assert.equal(matches(address, { prefix: 'ABC', suffix: '369' }), true);
    assert.equal(matches(address, { prefix: 'abc', suffix: '369' }), true);
    assert.equal(matches(address, { prefix: 'abd', suffix: '369' }), false);
  });

  it('refuses a target no address can satisfy instead of searching forever', async () => {
    await assert.rejects(mine({ prefix: 'g', suffix: '' }), /hex nibbles/);
    await assert.rejects(mine({ prefix: 'a'.repeat(41), suffix: '' }), /40 nibbles/);
    await assert.rejects(mine({ prefix: '', suffix: 'a'.repeat(41) }), /40 nibbles/);
    await assert.rejects(mine({ prefix: 'a'.repeat(40), suffix: 'b' }), /cannot match any address/);
  });
});
