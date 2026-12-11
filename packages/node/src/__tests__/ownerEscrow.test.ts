import { describe, expect, it } from 'vitest';
import { setsForEscrow, type OwnerConfig } from '../owner.js';

const OLD = '0x5Eb0A5F2CDDF39A5EE22F4d7b96cEA0c737eaE36' as const;
const NEW = '0x3693e69100000000000000000000000000000001' as const;
const T_OLD = '0x6a8BffcC00000000000000000000000000000002' as const;
const T_NEW = '0x3690C32900000000000000000000000000000003' as const;
const listing = { address: '0x32E76cF56A0B42876AaD04d5121740806f820220' as const, endpoint: '/dns4/provider.example', stake: 1n, pricePerGiBEpoch: 1n, capacityGiB: 100, region: 'SG' };

const cfg = (): Pick<OwnerConfig, 'escrow' | 'sets'> => ({
  escrow: OLD,
  sets: [{
    id: 'a', name: 'placed', createdAt: '2026-11-09T00:00:00Z', tier: 'hot', layout: { k: 1, m: 2 } as never,
    terms: { epochs: 720n, epochBlocks: 3600n, pricePerGiBEpoch: 1n, stake: 0n, challenges: 4, token: T_OLD, decimals: 6 },
    deals: [{ index: 0, dealId: 10n, provider: listing, replica: { v: 1 } as never }, { index: 1, dealId: null, provider: null }],
    repair: { vault: OLD, budgetId: '0x00', body: { escrow: OLD } } as never,
  }, {
    id: 'b', name: 'never placed', createdAt: '2026-11-09T00:00:00Z', layout: { k: 1, m: 2 } as never,
    terms: { epochs: 720n, epochBlocks: 3600n, pricePerGiBEpoch: 1n, stake: 0n, challenges: 4, token: T_OLD, decimals: 6 },
    deals: [{ index: 0, dealId: null, provider: null }],
  }],
});

describe('owner setup on another escrow', () => {
  it('keeps every deal when the escrow is the same (any letter case)', () => {
    const c = cfg();
    const r = setsForEscrow(c, OLD.toLowerCase() as typeof OLD, T_NEW);
    expect(r.moved).toBe(0);
    expect(r.sets).toBe(c.sets);
  });

  it('unplaces every shard, drops the old whitened replica and pays in the new token', () => {
    const r = setsForEscrow(cfg(), NEW, T_NEW);
    expect(r.moved).toBe(1);
    // the repair ticket names the old escrow and vault: it does not follow the set to the new escrow
    expect(r.sets[0]!.repair).toBeUndefined();
    for (const s of r.sets) {
      expect(s.terms.token).toBe(T_NEW);
      expect(s.terms.decimals).toBe(6);
      for (const d of s.deals) expect(d).toEqual({ index: d.index, dealId: null, provider: null });
    }
  });
});

describe('test epoch override', () => {
  it('applies only on a test chain and within 60–3600 s', async () => {
    const { testEpochSeconds } = await import('../pins.js');
    const env = { GHOSTDRIVE_TEST_EPOCH_SECONDS: '120' } as NodeJS.ProcessEnv;
    expect(testEpochSeconds('https://base-sepolia-rpc.publicnode.com', env)).toBe(120);
    expect(testEpochSeconds('https://mainnet.base.org', env)).toBeUndefined();
    expect(testEpochSeconds('https://base-sepolia-rpc.publicnode.com', { GHOSTDRIVE_TEST_EPOCH_SECONDS: '10' } as NodeJS.ProcessEnv)).toBeUndefined();
    expect(testEpochSeconds('https://base-sepolia-rpc.publicnode.com', {} as NodeJS.ProcessEnv)).toBeUndefined();
  });
});
