import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import {
  encodeAbiParameters, encodeFunctionData, getAddress, keccak256, parseEther, parseSignature, stringToHex, toHex, zeroAddress, zeroHash,
  type Address, type Hex,
} from 'viem';
import { emissionTable, firstYearTable } from '../../protocol/src/emission.ts';
import { SUPPLY } from '../scripts/lib/config.ts';
import { loadSuiteConfigV4, type V4File } from '../scripts/lib/configV4.ts';
import { checkSuiteV4, deploySuiteV4, newRecordV4 } from '../scripts/lib/suiteV4.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
const { viem, networkHelpers } = await network.create();
const publicClient = await viem.getPublicClient();
const chainId = await publicClient.getChainId();
const W = (await viem.getWalletClients()) as any[];
const [deployer, controller, treasury, alice, bob, carol, ev1, ev2, ev3, seller, facilitator, stranger] = W;
const as = (w: any) => ({ account: w.account });
const addr = (w: any): Address => getAddress(w.account.address);
const HOUR = 3600n;
const DAY = 86_400n;
const YEAR = 365n * DAY;
const gas: Record<string, bigint> = {};
const record = async (name: string, hash: Hex) => {
  const r = await publicClient.waitForTransactionReceipt({ hash });
  if (!gas[name]) gas[name] = r.gasUsed;
  return r;
};
const now = async () => BigInt((await publicClient.getBlock()).timestamp);

// Deterministic PRNG for the property tests (same sequence every run).
function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const randBig = (r: () => number, max: bigint) => (BigInt(Math.floor(r() * 2 ** 52)) * max) / 2n ** 52n;

const BOUNDS = [HOUR, 90n * DAY, parseEther('369'), parseEther('369000')] as const;
const NODE = parseEther('3690');
const EVAL = parseEther('36900');

async function stakingUnit(rewards: 'usdc+drive' | 'none' = 'usdc+drive') {
  const drive = await viem.deployContract('MockToken');
  const usdc = await viem.deployContract('Mock3009');
  const staking = await viem.deployContract('StakingVault', [
    drive.address, addr(controller), addr(treasury), rewards === 'none' ? [] : [usdc.address, drive.address], [...BOUNDS], 369n * HOUR, NODE, EVAL, addr(deployer),
  ]);
  for (const w of [alice, bob, carol, ev1, ev2, ev3]) {
    await drive.write.mint([addr(w), parseEther('1000000')]);
    await drive.write.approve([staking.address, parseEther('1000000')], as(w));
  }
  return { drive, usdc, staking };
}

type Proposal = { epoch: bigint; root: Hex; cumulativeTotal: bigint; proofHash: Hex; registryHead: Hex; provedPower: bigint; validUntil: bigint };
const leaf = (account: Address, amount: bigint) =>
  keccak256(keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [account, amount])));
const pairRoot = (a: Hex, b: Hex) => keccak256((a.toLowerCase() < b.toLowerCase() ? a + b.slice(2) : b + a.slice(2)) as Hex);

async function signProposal(v: any, w: any, p: Proposal, prevEpoch: bigint, prevRoot: Hex): Promise<Hex> {
  return w.signTypedData({
    domain: { name: 'DRIVE MiningVault', version: '4', chainId, verifyingContract: v.address },
    types: { RootV4: [
      { name: 'epoch', type: 'uint64' }, { name: 'root', type: 'bytes32' }, { name: 'cumulativeTotal', type: 'uint256' }, { name: 'proofHash', type: 'bytes32' },
      { name: 'registryHead', type: 'bytes32' }, { name: 'provedPower', type: 'uint256' }, { name: 'prevEpoch', type: 'uint64' }, { name: 'prevRoot', type: 'bytes32' },
      { name: 'validUntil', type: 'uint64' },
    ] },
    primaryType: 'RootV4',
    message: { ...p, prevEpoch, prevRoot },
  });
}

async function proposeAndFinalize(v: any, p: Proposal, signers = [ev1, ev2]) {
  const cur = await v.read.current();
  const sigs = await Promise.all(signers.map((s) => signProposal(v, s, p, cur[4], cur[0])));
  const h = await v.write.propose([p, sigs], as(stranger));
  await networkHelpers.time.increase(HOUR);
  await v.write.finalize();
  return h;
}

// ── the whole suite, end to end ──────────────────────────────────────────────────────────────────────────────

describe('suite v4 end to end on the deploy script', () => {
  it('stake → vote → pay with fee → fee rewards → mining epoch with the gate → a tranche gated by wallets', async () => {
    const cfg = loadSuiteConfigV4({
      chainId,
      roles: { guardian: addr(controller), communityPublisher: addr(controller), evaluators: [addr(ev1), addr(ev2), addr(ev3)], threshold: 2 },
      earlyContributors: [{ beneficiary: addr(alice), parts: 1 }],
      registry: null,
      drandBlockSeconds: 0,
    });
    const thresholds = [0n, 3n, 5n, 8n] as [bigint, bigint, bigint, bigint];
    const c = { ...cfg, thresholds };
    let rec = newRecordV4(c, addr(deployer));
    const env = { viem, publicClient, deployer };
    const s = await deploySuiteV4(env, c, rec, (x) => { rec = x; });
    const checks = await checkSuiteV4(env, c, s, rec);
    assert.deepEqual(checks.filter((x) => !x.ok), []);
    assert.equal(await s.token.read.totalSupply(), SUPPLY);

    // early contributor vesting funds the participants (alice is the beneficiary)
    await networkHelpers.time.increase(15n * DAY);
    await s.vesting[0].write.release([s.token.address], as(alice));
    const people = [alice, bob, carol, ev1, ev2, ev3];
    for (const w of people.slice(1)) await s.token.write.transfer([addr(w), parseEther('100000')], as(alice));
    for (const w of people) await s.token.write.approve([s.staking.address, parseEther('100000')], as(w));
    for (const w of [ev1, ev2, ev3]) await s.staking.write.stake([EVAL], as(w));
    await s.staking.write.stake([parseEther('50000')], as(alice));
    for (const w of [bob, carol]) await s.staking.write.stake([NODE], as(w));
    await networkHelpers.mine(2);

    // a DAO vote on stDRIVE: release liquidity tranche T0 to the timelock
    const callData = encodeFunctionData({ abi: [{ type: 'function', name: 'release', inputs: [], outputs: [], stateMutability: 'nonpayable' }], functionName: 'release' });
    const description = '# T0: open the DAO-owned pool with 1% of supply';
    await s.governor.write.propose([[s.liquidity.address], [0n], [callData], description], as(alice));
    const descHash = keccak256(stringToHex(description));
    const id = (await s.governor.read.hashProposal([[s.liquidity.address], [0n], [callData], descHash])) as bigint;
    await networkHelpers.time.increase(BigInt(c.base.t.votingDelay) + 1n);
    for (const w of [alice, ev1, ev2]) await s.governor.write.castVote([id, 1], as(w));
    await networkHelpers.time.increase(BigInt(c.base.t.votingPeriod) + 1n);
    await s.governor.write.queue([[s.liquidity.address], [0n], [callData], descHash], as(stranger));
    await networkHelpers.time.increase(BigInt(c.base.t.timelockDelay) + 1n);
    await s.governor.write.execute([[s.liquidity.address], [0n], [callData], descHash], as(stranger));
    assert.equal(await s.token.read.balanceOf([s.timelock.address]), c.tranches[0]);

    // pay for work in USDC through the router; the fee reaches stakers
    await s.usdc.write.faucet([addr(bob), 10_000_000_000n]);
    await s.usdc.write.approve([s.feeRouter.address, 10_000_000_000n], as(bob));
    await s.feeRouter.write.pay([s.usdc.address, addr(seller), 1_000_000_000n, keccak256(toHex('job-1'))], as(bob));
    await s.feeVault.write.distribute([s.usdc.address]);
    const fee = (1_000_000_000n * 369n) / 10_000n;
    assert.equal(await s.usdc.read.balanceOf([s.timelock.address]), fee - (fee * 3000n) / 10_000n - (fee * 2000n) / 10_000n);
    const before = (await s.usdc.read.balanceOf([addr(carol)])) as bigint;
    await s.staking.write.claimRewards(as(carol));
    assert.ok(((await s.usdc.read.balanceOf([addr(carol)])) as bigint) > before);

    // a mining epoch with the gate: no power → only 30% payable
    const t = await now();
    const u = (await s.utilityMining.read.unlocked([t + 60n])) as bigint;
    const thirty = (u * 3000n) / 10_000n;
    const lb = leaf(addr(bob), parseEther('100')); const lc = leaf(addr(carol), parseEther('100'));
    const p0: Proposal = { epoch: 1n, root: pairRoot(lb, lc), cumulativeTotal: thirty + parseEther('1'), proofHash: zeroHash, registryHead: zeroHash, provedPower: 0n, validUntil: t + DAY };
    const sig0 = await Promise.all([ev1, ev2].map((e) => signProposal(s.utilityMining, e, p0, 0n, zeroHash)));
    await assert.rejects(s.utilityMining.write.propose([p0, sig0], as(stranger)), /AboveUnlocked/);
    const p1 = { ...p0, cumulativeTotal: parseEther('200'), provedPower: c.baselineBytes };
    await proposeAndFinalize(s.utilityMining, p1);
    await s.utilityMining.write.claim([addr(bob), parseEther('100'), [lc]], as(stranger));
    await s.utilityMining.write.claim([addr(carol), parseEther('100'), [lb]], as(stranger));

    // T1 needs 3 wallets (stakers + paid) and the spacing; it passes a second vote
    assert.ok(((await s.liquidity.read.wallets()) as bigint) >= 3n);
    await networkHelpers.time.increase(c.spacing);
    const d2 = '# T1';
    await s.governor.write.propose([[s.liquidity.address], [0n], [callData], d2], as(alice));
    const id2 = (await s.governor.read.hashProposal([[s.liquidity.address], [0n], [callData], keccak256(stringToHex(d2))])) as bigint;
    await networkHelpers.time.increase(BigInt(c.base.t.votingDelay) + 1n);
    for (const w of [alice, ev1, ev2]) await s.governor.write.castVote([id2, 1], as(w));
    await networkHelpers.time.increase(BigInt(c.base.t.votingPeriod) + 1n);
    await s.governor.write.queue([[s.liquidity.address], [0n], [callData], keccak256(stringToHex(d2))], as(stranger));
    await networkHelpers.time.increase(BigInt(c.base.t.timelockDelay) + 1n);
    await s.governor.write.execute([[s.liquidity.address], [0n], [callData], keccak256(stringToHex(d2))], as(stranger));
    assert.equal(await s.liquidity.read.next(), 2n);

    // supply is conserved: nothing minted, everything somewhere
    assert.equal(await s.token.read.totalSupply(), SUPPLY);
  });
});

void getAddress; void deployer;

void parseSignature; void emissionTable; void firstYearTable; void rng; void stakingUnit; void record; void BOUNDS;

describe('v4 suite config table pools', () => {
  it('refuses a table that sums to 100,000 pcm but contradicts the pools it cross-checks', () => {
    const v4 = JSON.parse(readFileSync(new URL('../config/v4.json', import.meta.url), 'utf8')) as V4File;
    // One pcm moved between rows: the old sum-only check loaded this allocation.
    const moved = { ...v4.tablePools, 'Proof-of-Utility mining': 69301, 'Community activity': 5939 };
    assert.throws(() => loadSuiteConfigV4({ v4: { ...v4, tablePools: moved } }), /table pool "Proof-of-Utility mining" is 69301 pcm, not the 69300 pcm/);
    const dropped = { ...v4.tablePools, 'Proof-of-Utility mining': 72990 } as Record<string, number | string>;
    delete dropped['Early contributors'];
    assert.throws(() => loadSuiteConfigV4({ v4: { ...v4, tablePools: dropped } }), /table pool "Early contributors" is missing/);
    const invented = { ...v4.tablePools, 'Bogus pool': 0 };
    assert.throws(() => loadSuiteConfigV4({ v4: { ...v4, tablePools: invented } }), /unknown table pool "Bogus pool"/);
    assert.ok(loadSuiteConfigV4({ v4: structuredClone(v4) }).hash);
  });
});
