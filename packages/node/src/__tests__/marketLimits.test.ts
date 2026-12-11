import { describe, expect, it } from 'vitest';
import { NotEnoughProvidersError, selectProviders, type ProviderListing } from '../market.js';

let n = 0;
function listing(pricePerGiBEpoch = 5n): ProviderListing {
  n += 1;
  return {
    address: `0x${n.toString(16).padStart(40, '0')}` as `0x${string}`,
    endpoint: `/ip4/198.51.${n}.10/tcp/4001/p2p/12D3KooWPeer${n}`,
    stake: 100n, pricePerGiBEpoch, capacityGiB: 1000, region: 'DE',
  };
}

describe('selectProviders limits', () => {
  it('refuses a negative price cap or a reliability floor outside 0..1 instead of picking nobody', () => {
    const pool = [listing(), listing()];
    for (const opts of [
      { count: 1, shardGiB: 1, maxPricePerGiBEpoch: -1n },
      { count: 1, shardGiB: 1, minReliability: Number.NaN },
      { count: 1, shardGiB: 1, minReliability: -0.1 },
      { count: 1, shardGiB: 1, minReliability: 1.1 },
    ]) expect(() => selectProviders(pool, new Map(), opts)).toThrow(RangeError);
  });

  it('keeps the edges: a zero cap picks a free provider, a floor of 1 is merely unmet', () => {
    expect(selectProviders([listing(0n), listing()], new Map(), { count: 1, shardGiB: 1, maxPricePerGiBEpoch: 0n })).toHaveLength(1);
    expect(() => selectProviders([listing()], new Map(), { count: 1, shardGiB: 1, minReliability: 1 })).toThrow(NotEnoughProvidersError);
    expect(selectProviders([listing()], new Map(), { count: 1, shardGiB: 1, minReliability: 0 })).toHaveLength(1);
  });
});
