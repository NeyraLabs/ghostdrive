import { describe, expect, it } from 'vitest';
import { fromJson } from '../owner.js';

type OwnerJson = Parameters<typeof fromJson>[0];
const saved = (patch: Record<string, unknown> = {}): OwnerJson => ({
  rpcUrl: 'https://rpc.example',
  escrow: '0x00000000000000000000000000000000000000e5',
  registry: '0x00000000000000000000000000000000000000e6',
  token: '0x00000000000000000000000000000000000000aa',
  sets: [{
    id: 'set-1', name: 'file', createdAt: '2026-01-01T00:00:00.000Z', layout: {},
    terms: { epochs: '10', epochBlocks: '5', pricePerGiBEpoch: '9007199254740993', stake: '7', challenges: 32, token: '0x00000000000000000000000000000000000000aa' },
    deals: [{
      index: 0, dealId: '9007199254740993',
      provider: { address: '0x00000000000000000000000000000000000000bb', endpoint: '/dns4/example/tcp/4369', stake: '9007199254740993', pricePerGiBEpoch: '3', capacityGiB: 1, region: 'ZZ' },
    }],
    ...patch,
  }],
} as unknown as OwnerJson);

describe('fromJson', () => {
  it('reads the BigInt terms, deal id and listing amounts exactly as written', () => {
    const set = fromJson(saved()).sets[0]!;
    expect(set.terms.pricePerGiBEpoch).toBe(9007199254740993n);
    expect(set.deals[0]!.dealId).toBe(9007199254740993n);
    expect(set.deals[0]!.provider!.stake).toBe(9007199254740993n);
  });

  it('refuses a bare JSON number, which JSON.parse has already rounded', () => {
    const bare = JSON.parse(JSON.stringify(saved()).replace('"9007199254740993"', '9007199254740993')) as OwnerJson;
    expect(() => fromJson(bare)).toThrow(/decimal string/);
  });

  it('refuses a term, deal id or listing amount BigInt() would read as another amount', () => {
    const terms = { epochs: '10', epochBlocks: '5', pricePerGiBEpoch: '3', stake: '7', challenges: 32, token: '0x00000000000000000000000000000000000000aa' };
    for (const bad of [{ ...terms, stake: '-5' }, { ...terms, epochs: '0x10' }, { ...terms, pricePerGiBEpoch: '' }]) {
      expect(() => fromJson(saved({ terms: bad }))).toThrow(/decimal string/);
    }
    expect(() => fromJson(saved({ deals: [{ index: 0, dealId: '-3', provider: null }] }))).toThrow(/decimal string/);
    expect(() => fromJson(saved({
      deals: [{ index: 0, dealId: null, provider: { address: '0xbb', endpoint: '/dns4/example/tcp/4369', stake: '1.5', pricePerGiBEpoch: '3', capacityGiB: 1, region: 'ZZ' } }],
    }))).toThrow(/decimal string/);
  });
});
