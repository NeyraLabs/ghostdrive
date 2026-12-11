import { describe, expect, it } from 'vitest';
import { StakeWatch, registerProvider, stakePlan } from '../providerStake.js';

const MIN = 100_000_000n; // 100 tUSDC
const BPS = 1_000n; // a slash takes 10 % of the bond
const ME = '0x00000000000000000000000000000000000000a1';
const REG = '0x00000000000000000000000000000000000000b2';
const TOKEN = '0x00000000000000000000000000000000000000c3';

describe('provider bond plan', () => {
  it('a bond at exactly the minimum is one slash from unlisting', () => {
    expect(stakePlan(MIN, MIN, BPS, true, false).state).toBe('thin');
  });

  it('a slashed bond below the minimum is unlisted and topped up to the minimum plus the margin', () => {
    // example: 100 tUSDC − 0.0036 tUSDC slashed → unlisted
    const p = stakePlan(MIN - 3_600n, MIN, BPS, true, false);
    expect(p.state).toBe('unlisted');
    expect(p.topUp).toBe(MIN + MIN / 4n - (MIN - 3_600n));
    expect(stakePlan(MIN - 3_600n + p.topUp, MIN, BPS, true, false).state).toBe('listed');
  });

  it('never a negative top-up; unregistered and exiting providers are left alone', () => {
    expect(stakePlan(MIN * 2n, MIN, BPS, true, false)).toEqual({ state: 'listed', topUp: 0n });
    expect(stakePlan(MIN + MIN / 2n, MIN, 5_000n, true, false)).toEqual({ state: 'thin', topUp: 0n }); // thin, already above the target
    expect(stakePlan(0n, MIN, BPS, false, false).state).toBe('unregistered');
    expect(stakePlan(MIN - 1n, MIN, BPS, true, true)).toEqual({ state: 'exiting', topUp: 0n });
  });
});

/** A registry and token in memory; every write is recorded, and each one takes `delayMs`. */
function fakeChain(stake: bigint, tokens: bigint, delayMs = 0) {
  const writes: string[] = [];
  const st = { stake };
  const publicClient = {
    readContract: async ({ functionName }: { functionName: string }) => {
      switch (functionName) {
        case 'MIN_STAKE': return MIN;
        case 'SLASH_BPS': return Number(BPS);
        case 'TOKEN': return TOKEN;
        case 'providerOf': return { endpoint: '/p2p/x', stake: st.stake, pricePerGiBEpoch: 1n, capacityGiB: 1, region: '0x5a5a', registeredAt: 1n, exitAt: 0n };
        case 'balanceOf': return tokens;
        case 'allowance': return 0n;
        default: throw new Error(functionName);
      }
    },
    waitForTransactionReceipt: async () => ({ status: 'success' }),
  };
  const walletClient = {
    account: { address: ME }, chain: undefined,
    writeContract: async ({ functionName, args }: { functionName: string; args: [bigint] | [string, bigint] }) => {
      await new Promise((r) => setTimeout(r, delayMs));
      writes.push(functionName);
      if (functionName === 'addStake') st.stake += args[0] as bigint;
      return '0x01' as const;
    },
  };
  return { publicClient, walletClient, writes, st };
}

const watch = (c: ReturnType<typeof fakeChain>, extra: Partial<ConstructorParameters<typeof StakeWatch>[0]> = {}) =>
  new StakeWatch({ publicClient: c.publicClient as never, walletClient: c.walletClient as never, registry: REG, ...extra });

describe('stake watch', () => {
  it('thin: says so, sends nothing', async () => {
    const c = fakeChain(MIN, 1_000n * 10n ** 6n);
    const lines: string[] = [];
    expect((await watch(c, { log: (l) => lines.push(l) }).check()).state).toBe('thin');
    expect(c.writes).toEqual([]);
    expect(lines.some((l) => /one slash from unlisting/.test(l))).toBe(true);
  });

  it('unlisted: approves and adds stake to the margin, once, even when two checks overlap', async () => {
    const c = fakeChain(MIN - 3_600n, 1_000n * 10n ** 6n, 30);
    const w = watch(c);
    const [a, b] = await Promise.all([w.check(), w.check()]);
    expect(a.state).toBe('listed');
    expect(b).toBe(a);
    expect(c.writes).toEqual(['approve', 'addStake']);
    expect(c.st.stake).toBe(MIN + MIN / 4n);
  });

  it('too few tokens (with the reserve for deal stakes): says so and sends nothing', async () => {
    const c = fakeChain(MIN - 3_600n, 30n * 10n ** 6n);
    const lines: string[] = [];
    const s = await watch(c, { reserve: 10n * 10n ** 6n, log: (l) => lines.push(l) }).check();
    expect(s.state).toBe('unlisted');
    expect(c.writes).toEqual([]);
    expect(lines.some((l) => /cannot restake/.test(l))).toBe(true);
  });

  it('a provider slashed again and again stays unlisted after the weekly cap', async () => {
    const c = fakeChain(MIN - 3_600n, 10_000n * 10n ** 6n);
    const lines: string[] = [];
    const w = watch(c, { maxRestakes: 2, log: (l) => lines.push(l) });
    for (let i = 0; i < 3; i++) { await w.check(); c.st.stake = MIN - 3_600n; } // slashed again after each restake
    expect(c.writes.filter((x) => x === 'addStake')).toHaveLength(2);
    expect(lines.some((l) => /staying unlisted/.test(l))).toBe(true);
  });
});

describe('registerProvider', () => {
  const terms = { endpoint: '/dns4/example.com/tcp/4001/p2p/peer', price: 10n, capacity: 100, region: '0x5a5a' as const, stake: MIN };
  function chain(approveStatus: string) {
    const writes: string[] = [];
    const publicClient = {
      readContract: async () => TOKEN,
      waitForTransactionReceipt: async ({ hash }: { hash: string }) => ({ status: hash === '0x01' ? approveStatus : 'success' }),
    };
    const walletClient = {
      account: { address: ME }, chain: undefined,
      writeContract: async ({ functionName }: { functionName: string }) => { writes.push(functionName); return functionName === 'approve' ? '0x01' as const : '0x02' as const; },
    };
    return { writes, run: () => registerProvider({ publicClient: publicClient as never, walletClient: walletClient as never, registry: REG, ...terms }) };
  }
  it('does not send register after a reverted stake approve', async () => {
    const c = chain('reverted');
    await expect(c.run()).rejects.toThrow(/stake approve reverted/);
    expect(c.writes).toEqual(['approve']);
  });
  it('approves, then registers, when the approve succeeds', async () => {
    const c = chain('success');
    expect(await c.run()).toEqual({ hash: '0x02', status: 'success' });
    expect(c.writes).toEqual(['approve', 'register']);
  });
});
