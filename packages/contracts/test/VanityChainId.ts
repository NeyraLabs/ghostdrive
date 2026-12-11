import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { effectiveSalt, mineSalt } from '../scripts/lib/vanity.ts';

const ZERO = '0x0000000000000000000000000000000000000000' as const;
const HASH = `0x${'00'.repeat(32)}` as const;

describe('vanity chainId', () => {
  it('refuses a chainId no chain has instead of searching under a guard nothing reproduces', async () => {
    for (const chainId of [-1, 0, 1.5, Number.NaN, 2 ** 53]) {
      await assert.rejects(
        mineSalt({ mode: 'createx', factory: ZERO, sender: ZERO, chainId, initCodeHash: HASH, target: { prefix: '369', suffix: '369' }, workers: 1 }),
        /chainId must be a positive integer/,
      );
    }
    assert.throws(() => effectiveSalt('createx', ZERO, -1, HASH), /chainId must be a positive integer/);
    assert.match(effectiveSalt('createx', ZERO, 84532, HASH), /^0x[0-9a-f]{64}$/);
  });
});
