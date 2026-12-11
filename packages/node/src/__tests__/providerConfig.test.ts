import { describe, expect, it } from 'vitest';
import { providerConfigOf } from '../provider.js';

const valid = {
  rpcUrl: 'https://rpc.example', escrow: '0x00000000000000000000000000000000000000e5',
  deals: [{ dealId: '9007199254740993', cap: 'cap-1' }],
  offers: { minPricePerGiBEpoch: '100000000000000000000', maxStake: '0', tokens: ['0x00000000000000000000000000000000000000aa'] },
};

describe('providerConfigOf', () => {
  it('keeps a config as written, unknown fields and all', () => {
    const cfg = { ...valid, futureField: true };
    expect(providerConfigOf(cfg)).toBe(cfg);
    expect(providerConfigOf({ rpcUrl: valid.rpcUrl, escrow: valid.escrow, deals: [] })).not.toBeNull();
    expect(providerConfigOf({
      ...valid, deals: [{ dealId: '7', shard: { layout: { k: 2, m: 1 }, index: 0, pad: 3 } }],
    })).not.toBeNull();
  });

  it('refuses a bare JSON number where a BigInt is stored as a string', () => {
    // JSON.parse has already rounded 9007199254740993 to ...992: serving it would prove another deal.
    const bareDeal = JSON.parse('{"rpcUrl":"https://rpc.example","escrow":"0xe5","deals":[{"dealId":9007199254740993,"cap":"cap-1"}]}') as unknown;
    expect(providerConfigOf(bareDeal)).toBeNull();
    const bareLimit = JSON.parse('{"rpcUrl":"https://rpc.example","escrow":"0xe5","deals":[],"offers":{"minPricePerGiBEpoch":9007199254740993,"maxStake":"5"}}') as unknown;
    expect(providerConfigOf(bareLimit)).toBeNull();
  });

  it('refuses a deal id or offer limit BigInt() would read as another amount, or throw on', () => {
    for (const dealId of ['-3', '0x10', '1.5', '', ' 7', 'abc']) {
      expect(providerConfigOf({ ...valid, deals: [{ dealId, cap: 'cap-1' }] })).toBeNull();
    }
    for (const maxStake of ['-5', '0x10', '']) {
      expect(providerConfigOf({ ...valid, offers: { ...valid.offers, maxStake } })).toBeNull();
    }
  });

  it('refuses a shape the daemon would crash on instead of starting without a provider', () => {
    expect(providerConfigOf(null)).toBeNull();
    expect(providerConfigOf({ rpcUrl: valid.rpcUrl, escrow: valid.escrow })).toBeNull(); // no deals
    expect(providerConfigOf({ ...valid, deals: [{ dealId: '7' }] })).toBeNull(); // neither cap nor shard
    expect(providerConfigOf({ ...valid, offers: { ...valid.offers, tokens: '0xaa' } })).toBeNull();
  });
});
