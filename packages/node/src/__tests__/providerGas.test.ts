import { describe, expect, it } from 'vitest';
import { GasWatch, gasRefusal, proofGas, runway, topUpWeiFromEnv } from '../providerGas.js';

const GWEI = 1_000_000_000n;
const hot = { epochSeconds: 3600, challenges: 32 };
const cold = { epochSeconds: 43_200, challenges: 16 };

describe('proof gas', () => {
  it('fits the measured Base Sepolia receipts (32 challenges: 680k–820k gas)', () => {
    expect(proofGas(32)).toBeGreaterThanOrEqual(680_000n);
    expect(proofGas(32)).toBeLessThanOrEqual(820_000n);
    expect(proofGas(16)).toBeLessThan(proofGas(32));
  });
});

describe('runway', () => {
  it('turns a balance into hours and proofs at the deals’ proof rate', () => {
    const gasPerProof = proofGas(32);
    // exactly 10 hourly proofs of one hot deal at 0.006 gwei
    const balance = gasPerProof * 6_000_000n * 10n;
    const r = runway(balance, 6_000_000n, [hot]);
    expect(r.hoursLeft).toBeCloseTo(10, 5);
    expect(r.proofsLeft).toBe(10);
    expect(r.gasPerHour).toBe(gasPerProof);
  });

  it('a cold deal (12 h epochs) costs a fraction of a hot one per hour', () => {
    const one = runway(10n ** 15n, GWEI / 100n, [hot]);
    const both = runway(10n ** 15n, GWEI / 100n, [hot, cold]);
    expect(both.hoursLeft).toBeLessThan(one.hoursLeft);
    expect(both.hoursLeft / one.hoursLeft).toBeGreaterThan(0.95);
  });

  it('is unbounded in hours with nothing to prove', () => {
    expect(runway(10n ** 15n, GWEI, []).hoursLeft).toBe(Infinity);
  });
});

describe('new deals and gas', () => {
  it('refuses a deal the wallet could not keep proving for the minimum hours, and takes it with enough gas', () => {
    const price = 6_000_000n; // 0.006 gwei, Base Sepolia today
    const thin = proofGas(32) * price * 20n; // ~20 hourly proofs for everything
    expect(gasRefusal(thin, price, [hot], hot, 72)).toMatch(/not enough gas/);
    const ample = proofGas(32) * price * 1_000n;
    expect(gasRefusal(ample, price, [hot], hot, 72)).toBeNull();
  });

  it('the watch reports low gas once, refuses offers from its last check and tops up from the funder', async () => {
    let balance = proofGas(32) * 6_000_000n * 5n; // 5 h for one hot deal
    const sent: bigint[] = [];
    const logs: string[] = [];
    const publicClient = {
      getBalance: async () => balance,
      getGasPrice: async () => 6_000_000n,
      waitForTransactionReceipt: async () => ({ status: 'success' }),
    };
    const funder = { account: { address: '0x00000000000000000000000000000000000000f0' }, chain: undefined, sendTransaction: async ({ value }: { value: bigint }) => { sent.push(value); balance += value; return '0x1' as const; } };
    let t = 0;
    const watch = new GasWatch({
      publicClient: publicClient as never, wallet: '0x00000000000000000000000000000000000000a1', commitments: () => [hot],
      funder: funder as never, topUpWei: 10n ** 15n, now: () => t, log: (l) => logs.push(l),
    });
    expect(watch.refusal(hot)).toBeNull(); // no check yet
    const s = await watch.check();
    expect(s.low).toBe(false); // the status is read again after the top-up: the new balance shows at once
    expect(sent).toEqual([10n ** 15n]);
    expect(logs.some((l) => /gas low/.test(l))).toBe(true);
    expect(logs.some((l) => /topped up/.test(l))).toBe(true);
    t += 60_000;
    await watch.check(); // topped up: enough now, and no second top-up within the hour
    expect(sent.length).toBe(1);
    expect(watch.last?.low).toBe(false);
  });
});

describe('the top-up amount from the environment', () => {
  it('is unset when blank, and a positive decimal amount of wei when set', () => {
    expect(topUpWeiFromEnv(undefined)).toBeUndefined();
    expect(topUpWeiFromEnv('')).toBeUndefined();
    expect(topUpWeiFromEnv('  ')).toBeUndefined();
    expect(topUpWeiFromEnv('500000000000000')).toBe(500_000_000_000_000n);
    expect(topUpWeiFromEnv(' 500000000000000\n')).toBe(500_000_000_000_000n);
  });

  it('refuses a non-decimal, zero or negative amount by name instead of passing it to BigInt', () => {
    for (const bad of ['0x10', '0o17', '0b101', '1e18', '0.0005', '-100', '0', '1_000', 'abc']) {
      expect(() => topUpWeiFromEnv(bad), bad).toThrow(/GHOSTDRIVE_PROVIDER_TOPUP_WEI must be a positive decimal/);
    }
  });
});
