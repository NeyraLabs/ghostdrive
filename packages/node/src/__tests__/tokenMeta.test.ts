import { beforeEach, describe, expect, it } from 'vitest';
import { formatTokenUnits, quotePin, tokenBaseUnits } from '@ghostdrive/protocol';
import { clearTokenMetaCache, dealAmountProblem, readTokenMeta, tokenUsdFor, type TokenReader } from '../tokenMeta.js';

const TOKEN = `0x${'a'.repeat(40)}` as const;
beforeEach(() => clearTokenMetaCache());

describe('token units', () => {
  it('round-trip whole tokens ↔ base units for 6 and 18 decimals', () => {
    expect(tokenBaseUnits(1.081054, 6)).toBe(1_081_054n);
    expect(formatTokenUnits(1_081_054n, 6)).toBe('1.081054');
    expect(tokenBaseUnits(1.081054, 18)).toBe(1_081_054_000_000_000_000n);
    expect(formatTokenUnits(1_081_054_000_000_000_000n, 18)).toBe('1.081054');
    expect(tokenBaseUnits(0.0000001, 6)).toBe(1n); // never 0
    expect(tokenBaseUnits(0.0000054, 6)).toBe(5n); // to the nearest unit
    expect(formatTokenUnits(5n, 0)).toBe('5');
  });

  it('a quote costs the same dollars whatever the decimals, and 18 decimals keep the old prices', () => {
    const base = { tier: 'hot' as const, bytes: 10_000, blocks: 1, months: 1, tokenUsd: 1 };
    const q6 = quotePin({ ...base, decimals: 6 });
    const q18 = quotePin({ ...base, decimals: 18 });
    expect(Math.abs(q6.totalUsd - q18.totalUsd) / q18.totalUsd).toBeLessThan(0.01); // within 1%: tUSDC has 6 places
    expect(q18.totalTokens / q6.totalTokens).toBeGreaterThan(10n ** 11n);
    expect(quotePin({ ...base }).totalTokens).toBe(q18.totalTokens);
    expect(() => quotePin({ ...base, decimals: 77 })).toThrow(/decimals/);
  });
});

describe('readTokenMeta', () => {
  it('reads decimals and symbol once per token', async () => {
    let calls = 0;
    const chain: TokenReader = { readContract: (async (a: { functionName: string }) => { calls += 1; return a.functionName === 'decimals' ? 6 : 'tUSDC'; }) as never };
    expect(await readTokenMeta(chain, TOKEN)).toEqual({ decimals: 6, symbol: 'tUSDC' });
    expect(await readTokenMeta(chain, TOKEN)).toEqual({ decimals: 6, symbol: 'tUSDC' });
    expect(calls).toBe(2);
  });

  it('the same address through another reader is another token, not the first chain\'s meta', async () => {
    let calls = 0;
    const chainA: TokenReader = { readContract: (async (a: { functionName: string }) => { calls += 1; return a.functionName === 'decimals' ? 6 : 'tUSDC'; }) as never };
    const chainB: TokenReader = { readContract: (async (a: { functionName: string }) => a.functionName === 'decimals' ? 18 : 'OTHER') as never };
    expect(await readTokenMeta(chainA, TOKEN)).toEqual({ decimals: 6, symbol: 'tUSDC' });
    expect(await readTokenMeta(chainB, TOKEN)).toEqual({ decimals: 18, symbol: 'OTHER' });
    expect(await readTokenMeta(chainA, TOKEN)).toEqual({ decimals: 6, symbol: 'tUSDC' });
    expect(calls).toBe(2); // the first reader's entry is still cached
  });

  it('a token without symbol() still has decimals; a failed read is not cached', async () => {
    let fail = true;
    const chain: TokenReader = { readContract: (async (a: { functionName: string }) => {
      if (a.functionName === 'symbol') throw new Error('no symbol');
      if (fail) { fail = false; throw new Error('rpc down'); }
      return 18;
    }) as never };
    await expect(readTokenMeta(chain, TOKEN)).rejects.toThrow(/rpc down/);
    expect(await readTokenMeta(chain, TOKEN)).toEqual({ decimals: 18, symbol: 'tokens' });
  });

  it('prices: the owner first, then known symbols, else unknown', () => {
    expect(tokenUsdFor({ decimals: 6, symbol: 'tUSDC' })).toBe(1);
    expect(tokenUsdFor({ decimals: 18, symbol: 'tDRIVE' })).toBe(0.01);
    expect(tokenUsdFor({ decimals: 18, symbol: 'MYSTERY' })).toBeNull();
    expect(tokenUsdFor({ decimals: 18, symbol: 'MYSTERY' }, 3)).toBe(3);
  });
});

describe('dealAmountProblem: the last check before createDeal', () => {
  const tusdc = { decimals: 6, symbol: 'tUSDC' };
  it('refuses a pin priced for 18 decimals on a 6-decimal token, legacy sets included', () => {
    expect(dealAmountProblem({ total: 360_000_000_000_000_000n, meta: tusdc, balance: 10n ** 9n, tokenUsd: 1 })).toMatch(/priced for a 18-decimal token but tUSDC has 6.*reprice/);
    expect(dealAmountProblem({ total: 3_600n, meta: tusdc, pricedDecimals: 18, balance: 10n ** 9n, tokenUsd: 1 })).toMatch(/18-decimal/);
  });
  it('refuses what the wallet cannot pay, before the approve spends gas', () => {
    expect(dealAmountProblem({ total: 2_000_000n, meta: tusdc, pricedDecimals: 6, balance: 1_000_000n, tokenUsd: 1 })).toBe('the deal needs 2 tUSDC and the paying wallet holds 1 tUSDC');
  });
  it('refuses a deal above the owner\'s dollar cap; passes a normal one', () => {
    expect(dealAmountProblem({ total: 150_000_000n, meta: tusdc, pricedDecimals: 6, balance: 10n ** 12n, tokenUsd: 1 })).toMatch(/above the \$100 cap/);
    expect(dealAmountProblem({ total: 150_000_000n, meta: tusdc, pricedDecimals: 6, balance: 10n ** 12n, tokenUsd: 1, maxDealUsd: 500 })).toBeNull();
    expect(dealAmountProblem({ total: 3_600n, meta: tusdc, pricedDecimals: 6, balance: 1_000_000_000n, tokenUsd: 1 })).toBeNull();
  });
});
