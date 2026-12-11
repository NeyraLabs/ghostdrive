import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { zeroAddress, type Address } from 'viem';
import { SUPPLY } from '../scripts/lib/config.ts';
import { ROLE } from '../scripts/lib/suite.ts';
import { checkSuiteV5 } from '../scripts/lib/suiteV5.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
const ME = A(1); const GUARDIAN = A(99);
const fake = (address: Address, reads: Record<string, unknown> = {}) => ({
  address,
  read: new Proxy({}, {
    get: (_t, k) => async (...args: unknown[]) => {
      const v = reads[k as string];
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown)(...args) : v;
    },
  }),
});
const roles = (granted: [string, Address][]) => ([role, who]: [string, Address]) =>
  granted.some(([r, a]) => r === role && a.toLowerCase() === who.toLowerCase());

function suiteV5(timelockRoles: [string, Address][], highRoles: [string, Address][], over: Record<string, Record<string, unknown>> = {}) {
  const token = fake(A(10), { totalSupply: SUPPLY, balanceOf: 0n });
  const timelock = fake(A(11), { getMinDelay: 100n, hasRole: roles(timelockRoles) });
  const timelockHigh = fake(A(12), { getMinDelay: 200n, hasRole: roles(highRoles) });
  const staking = fake(A(13), {
    setup: zeroAddress, controller: timelock.address, treasury: timelock.address, drive: token.address,
    isSlasher: ([a]: [Address]) => a === A(20) || a === A(21), isRewardToken: true,
    nodeBond: 11n, evaluatorBond: 12n, unstakeDelay: 13n, ...over.staking,
  });
  const mining = (n: number, reserve: bigint, baseline: bigint) => fake(A(n), {
    admin: timelockHigh.address, guardian: GUARDIAN, reserve, baseline0: baseline, cumulativeAt: reserve,
  });
  const feeVault = fake(A(14), { treasuryBps: 5000n, stakersBps: 3000n, liquidityBps: 2000n });
  const s = {
    genesis: fake(A(15), { done: true }), token, usdc: fake(A(16)), timelock, timelockHigh, staking,
    governor: fake(A(17), { token: staking.address, proposalGuardian: GUARDIAN, proposalThreshold: 9n }),
    registryAnchor: null, feeVault,
    feeRouter: fake(A(18), { feeVault: feeVault.address, FEE_BPS: 369n }),
    utilityMining: mining(20, 10n, 7n), knowledgeMining: mining(21, 20n, 0n),
    devInfra: fake(A(22)), treasury: fake(A(23)),
    community: fake(A(24), { admin: timelockHigh.address, waveCap: (30n * 369n) / 10_000n }),
    faucet: fake(A(25), { amount: 14n, interval: 15 }), vesting: [], drand: null,
    escrow: fake(A(26), { FEE_VAULT: feeVault.address, BLOCK_SECONDS: 0n, DRAND: zeroAddress, ...over.escrow }),
    registry: fake(A(27), { TOKEN: A(16), ESCROW: A(26), MIN_STAKE: 16n, SLASH_BPS: 17, UNBONDING_SECONDS: 300n, ...over.registry }),
    guardian: GUARDIAN,
  } as any;
  const cfg = {
    vanity: { prefix: '', suffix: '' }, earlyContributors: [], feeSplit: [5000n, 3000n, 2000n],
    amounts: { utilityMining: 10n, knowledgeMining: 20n, community: 30n, faucet: 40n, liquidity: 50n, treasury: 60n, devInfra: 70n },
    baselineBytes: 7n, proposalThreshold: 9n, stakingContract: 'StakingVault',
    staking: { nodeBond: 11n, evaluatorBond: 12n, unstakeDelay: 13n }, faucet: { drip: 14n, interval: 15 },
    base: { t: { timelockDelay: 100, highRiskExtraDelay: 200, unbondingSeconds: 300 }, market: { drandBlockSeconds: 0n, minStake: 16n, slashBps: 17 } },
  } as any;
  const env = { deployer: { account: { address: ME } } } as any;
  const record = { checkedAt: '2026-01-01', contracts: {} } as any;
  return { env, cfg, s, record };
}

describe('checkSuiteV5 fee and market wiring', () => {
  it('fails on a miswired escrow fee vault, registry slash and staking node bond', async () => {
    const { env, cfg, s, record } = suiteV5(
      [],
      [[ROLE.canceller, GUARDIAN]],
      { escrow: { FEE_VAULT: A(123) }, registry: { SLASH_BPS: 999 }, staking: { nodeBond: 999n } },
    );
    const checks = await checkSuiteV5(env, cfg, s, record);
    assert.deepEqual(
      checks.filter((x) => !x.ok).map((x) => x.name).sort(),
      ['escrow.FEE_VAULT', 'registry.SLASH_BPS', 'staking.nodeBond'],
    );
  });
});
