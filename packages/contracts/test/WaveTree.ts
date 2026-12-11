import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildWaveTree } from '../scripts/lib/waves.ts';

const A = '0x0000000000000000000000000000000000000001';
const B = '0x0000000000000000000000000000000000000002';

describe('community wave tree', () => {
  it('refuses a negative amount instead of silently dropping the account', () => {
    assert.throws(
      () => buildWaveTree(1n, new Map([[A, -5n], [B, 10n]])),
      /wave amount for .* is negative/,
    );
  });

  it('still skips zero amounts and totals the positive claims', () => {
    const tree = buildWaveTree(1n, new Map([[A, 0n], [B, 10n]]));
    assert.equal(tree.total, 10n);
    assert.equal(tree.amount(B), 10n);
    assert.equal(tree.amount(A), 0n);
  });
});
