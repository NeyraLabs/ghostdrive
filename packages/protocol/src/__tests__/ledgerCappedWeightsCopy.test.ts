import { describe, expect, it } from 'vitest';
import { cappedWeights } from '../ledger.js';

describe('cappedWeights', () => {
  it('copies the weights on the no-cap path, so neither side can rewrite the other', () => {
    const weights = [3n, 1n];
    const split = cappedWeights(100n, weights, ['a', 'b'], 0);
    expect(split).toEqual({ budget: 100n, weights: [3n, 1n] });

    weights[0] = 999n;
    expect(split.weights[0]).toBe(3n);

    (split.weights as bigint[])[1] = 777n;
    expect(weights[1]).toBe(1n);
  });
});
