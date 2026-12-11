import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import {
  encodeAbiParameters, encodeFunctionData, getAddress, keccak256, parseEther, parseSignature, stringToHex, toHex, zeroAddress, zeroHash,
  type Address, type Hex,
} from 'viem';
import { emissionTable, firstYearTable } from '../../protocol/src/emission.ts';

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

// ── MiningVaultV4 ────────────────────────────────────────────────────────────────────────────────────────────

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

async function miningUnit(baseline = parseEther('1') /* any unit */, stakeAll = true) {
  const { drive, staking } = await stakingUnit();
  const reserve = parseEther('255717000');
  const start = await now();
  const v = await viem.deployContract('MiningVaultV4', [
    drive.address, emissionTable(reserve), start, HOUR, addr(controller), addr(treasury), [addr(ev1), addr(ev2), addr(ev3)], 2n, zeroAddress, staking.address, baseline,
  ]);
  await staking.write.finishSetup([[v.address]], as(deployer));
  await drive.write.mint([v.address, reserve]);
  if (stakeAll) {
    for (const e of [ev1, ev2, ev3]) await staking.write.stake([EVAL], as(e));
    for (const w of [alice, bob]) await staking.write.stake([NODE], as(w));
  }
  return { drive, staking, v, reserve, start };
}

async function proposeAndFinalize(v: any, p: Proposal, signers = [ev1, ev2]) {
  const cur = await v.read.current();
  const sigs = await Promise.all(signers.map((s) => signProposal(v, s, p, cur[4], cur[0])));
  const h = await v.write.propose([p, sigs], as(stranger));
  await networkHelpers.time.increase(HOUR);
  await v.write.finalize();
  return h;
}

describe('MiningVaultV4: growth gate, bonds, per-account cap, equivocation', () => {
  it('payable = 30% of the table at once + 70% scaled by proved power against a baseline doubling yearly', async () => {
    const { v, start } = await miningUnit(1_000_000n);
    const t = start + 10n * DAY;
    const u = (await v.read.unlocked([t])) as bigint;
    const immediate = (u * 3000n) / 10_000n;
    assert.equal(await v.read.payableAt([t, 0n]), immediate);
    assert.equal(await v.read.payableAt([t, 2_000_000n]), u);
    const base = (await v.read.baselineAt([t])) as bigint;
    assert.equal(await v.read.payableAt([t, base / 2n]), immediate + ((u - immediate) * (base / 2n)) / base);
    assert.equal(await v.read.baselineAt([start + YEAR]), 2_000_000n);
    assert.equal(await v.read.baselineAt([start + 3n * YEAR]), 8_000_000n);
    assert.equal(await v.read.baselineAt([start + YEAR + YEAR / 2n]), 3_000_000n);
    const ungated = await viem.deployContract('MiningVaultV4', [
      (await viem.deployContract('MockToken')).address, firstYearTable(parseEther('100')), start, HOUR, addr(controller), addr(treasury), [addr(ev1)], 1n, zeroAddress, zeroAddress, 0n,
    ]);
    assert.equal(await ungated.read.payableAt([t, 0n]), await ungated.read.unlocked([t]));
  });

  it('only bonded evaluators count; the root names no registry head without an anchor; above payable is refused', async () => {
    const { v, staking } = await miningUnit(1_000_000n);
    await networkHelpers.time.increase(5n * DAY);
    const t = await now();
    const cap0 = (await v.read.payableAt([t + 60n, 0n])) as bigint;
    const p: Proposal = { epoch: 1n, root: leaf(addr(alice), 1n), cumulativeTotal: cap0 / 2n, proofHash: zeroHash, registryHead: zeroHash, provedPower: 0n, validUntil: t + DAY };
    await staking.write.requestUnstake([1n], as(ev2)); // ev2 falls below the evaluator bond
    const cur = await v.read.current();
    const sigs = [await signProposal(v, ev1, p, cur[4], cur[0]), await signProposal(v, ev2, p, cur[4], cur[0])];
    await assert.rejects(v.write.propose([p, sigs], as(stranger)), /NotEnoughSignatures/);
    const sigs3 = [...sigs, await signProposal(v, ev3, p, cur[4], cur[0])];
    const bad = { ...p, registryHead: keccak256(toHex('x')) };
    await assert.rejects(v.write.propose([bad, [await signProposal(v, ev1, bad, cur[4], cur[0]), await signProposal(v, ev3, bad, cur[4], cur[0])]], as(stranger)), /RegistryHeadMismatch/);
    const tooMuch = { ...p, cumulativeTotal: cap0 * 2n };
    await assert.rejects(v.write.propose([tooMuch, [await signProposal(v, ev1, tooMuch, cur[4], cur[0]), await signProposal(v, ev3, tooMuch, cur[4], cur[0])]], as(stranger)), /AboveUnlocked/);
    await record('mining.propose', await v.write.propose([p, sigs3], as(stranger)));
  });

  it('power proved in a final root unlocks the growth part and is never taken back; a vetoed root unlocks nothing', async () => {
    const { v } = await miningUnit(1_000_000n);
    await networkHelpers.time.increase(30n * DAY);
    let t = await now();
    const p1: Proposal = { epoch: 1n, root: leaf(addr(alice), 1n), cumulativeTotal: 1n, proofHash: zeroHash, registryHead: zeroHash, provedPower: 2_000_000n, validUntil: t + DAY };
    const cur = await v.read.current();
    await v.write.propose([p1, [await signProposal(v, ev1, p1, cur[4], cur[0]), await signProposal(v, ev2, p1, cur[4], cur[0])]], as(stranger));
    await v.write.veto(as(treasury)); // guardian
    assert.equal(await v.read.maxPower(), 0n);
    t = await now();
    const p2 = { ...p1, epoch: 2n, validUntil: t + DAY };
    await proposeAndFinalize(v, p2);
    assert.equal(await v.read.maxPower(), 2_000_000n);
    t = await now();
    const full = (await v.read.payableAt([t + 60n, 2_000_000n])) as bigint;
    const p3: Proposal = { ...p2, epoch: 3n, provedPower: 0n, cumulativeTotal: full - parseEther('1'), validUntil: t + DAY };
    await proposeAndFinalize(v, p3); // power 0 now, but the highest power stays
  });

  it('claims need the node bond and never pay one account more than 3.69% of the table; the rest waits', async () => {
    const { v, drive, staking } = await miningUnit(1n); // baseline 1 byte: fully unlocked with any power
    await networkHelpers.time.increase(DAY);
    const t = await now();
    const cap = (await v.read.accountCap([t + 60n])) as bigint;
    const big = cap * 3n;
    const la = leaf(addr(alice), big); const lc = leaf(addr(carol), 1000n);
    const root = pairRoot(la, lc);
    const p: Proposal = { epoch: 1n, root, cumulativeTotal: big + 1000n, proofHash: zeroHash, registryHead: zeroHash, provedPower: 10n, validUntil: t + DAY };
    await proposeAndFinalize(v, p);
    await assert.rejects(v.write.claim([addr(carol), 1000n, [la]], as(carol)), /NotBonded/);
    const before = (await drive.read.balanceOf([addr(alice)])) as bigint;
    await record('mining.claim', await v.write.claim([addr(alice), big, [lc]], as(stranger)));
    const got = ((await drive.read.balanceOf([addr(alice)])) as bigint) - before;
    const capNow = (await v.read.accountCap([await now()])) as bigint;
    assert.equal(got, capNow);
    await assert.rejects(v.write.claim([addr(alice), big, [lc]], as(stranger)), /NothingToClaim/);
    await networkHelpers.time.increase(30n * DAY);
    await v.write.claim([addr(alice), big, [lc]], as(stranger)); // the cap grew: more of the leaf is paid
    assert.ok(((await v.read.claimed([addr(alice)])) as bigint) > capNow);
    assert.equal(await v.read.distinctWallets(), 1n);
    await staking.write.stake([NODE], as(carol));
    await v.write.claim([addr(carol), 1000n, [la]], as(carol));
    assert.equal(await v.read.distinctWallets(), 2n);
  });

  it('an evaluator who signs two roots for one epoch is slashed once', async () => {
    const { v, staking, drive } = await miningUnit(1n);
    await networkHelpers.time.increase(DAY);
    const t = await now();
    const a: Proposal = { epoch: 1n, root: leaf(addr(alice), 1n), cumulativeTotal: 1n, proofHash: zeroHash, registryHead: zeroHash, provedPower: 0n, validUntil: t + DAY };
    const b = { ...a, root: leaf(addr(bob), 1n) };
    const sa = await signProposal(v, ev3, a, 0n, zeroHash);
    const sb = await signProposal(v, ev3, b, 0n, zeroHash);
    await assert.rejects(v.write.proveEquivocation([a, a, 0n, zeroHash, sa, sa], as(stranger)), /NotEquivocation/);
    const sOther = await signProposal(v, ev2, b, 0n, zeroHash);
    await assert.rejects(v.write.proveEquivocation([a, b, 0n, zeroHash, sa, sOther], as(stranger)), /NotEquivocation/);
    await record('mining.proveEquivocation', await v.write.proveEquivocation([a, b, 0n, zeroHash, sa, sb], as(stranger)));
    assert.equal(await drive.read.balanceOf([addr(treasury)]), (EVAL * 369n) / 10_000n);
    assert.equal(await staking.read.isBonded([addr(ev3), true]), false);
    await assert.rejects(v.write.proveEquivocation([a, b, 0n, zeroHash, sa, sb], as(stranger)), /AlreadyPunished/);
  });

  it('rotating an evaluator out of the committee does not erase its equivocation', async () => {
    const { v, staking, drive } = await miningUnit(1n);
    await networkHelpers.time.increase(DAY);
    const t = await now();
    const a: Proposal = { epoch: 1n, root: leaf(addr(alice), 1n), cumulativeTotal: 1n, proofHash: zeroHash, registryHead: zeroHash, provedPower: 0n, validUntil: t + DAY };
    const b = { ...a, root: leaf(addr(bob), 1n) };
    const sa = await signProposal(v, ev3, a, 0n, zeroHash);
    const sb = await signProposal(v, ev3, b, 0n, zeroHash);
    // ev3 leaves the committee before anyone proves the fault; the bond is still staked.
    await v.write.setCommittee([[addr(ev1), addr(ev2), addr(carol)], 2n], as(controller));
    assert.equal(await v.read.isEvaluator([addr(ev3)]), false);
    const before = (await drive.read.balanceOf([addr(treasury)])) as bigint;
    await v.write.proveEquivocation([a, b, 0n, zeroHash, sa, sb], as(stranger));
    assert.equal(((await drive.read.balanceOf([addr(treasury)])) as bigint) - before, (EVAL * 369n) / 10_000n);
    assert.equal(await staking.read.isBonded([addr(ev3), true]), false);
    // an account that was never an evaluator is still not slashable for signing two roots
    const s1 = await signProposal(v, stranger, a, 0n, zeroHash);
    const s2 = await signProposal(v, stranger, b, 0n, zeroHash);
    await assert.rejects(v.write.proveEquivocation([a, b, 0n, zeroHash, s1, s2], as(stranger)), /NotEquivocation/);
  });

  // propose forces the committee to sign
  // the same epoch again after validUntil passes or the anchor moves; that used to count as equivocation.
  it('re-signing the same claim with a later expiry or a new registry head is not equivocation', async () => {
    const { v, staking } = await miningUnit(1n);
    await networkHelpers.time.increase(DAY);
    const t = await now();
    const a: Proposal = { epoch: 1n, root: leaf(addr(alice), 1n), cumulativeTotal: 1n, proofHash: zeroHash, registryHead: zeroHash, provedPower: 0n, validUntil: t + HOUR };
    const later = { ...a, validUntil: t + DAY };
    const moved = { ...a, registryHead: keccak256(toHex('next head')) };
    const sa = await signProposal(v, ev3, a, 0n, zeroHash);
    await assert.rejects(v.write.proveEquivocation([a, later, 0n, zeroHash, sa, await signProposal(v, ev3, later, 0n, zeroHash)], as(stranger)), /NotEquivocation/);
    await assert.rejects(v.write.proveEquivocation([a, moved, 0n, zeroHash, sa, await signProposal(v, ev3, moved, 0n, zeroHash)], as(stranger)), /NotEquivocation/);
    assert.equal(await staking.read.isBonded([addr(ev3), true]), true);
    // a different total for the same root is still a conflicting claim
    const total = { ...later, cumulativeTotal: 2n };
    await v.write.proveEquivocation([a, total, 0n, zeroHash, sa, await signProposal(v, ev3, total, 0n, zeroHash)], as(stranger));
    assert.equal(await staking.read.isBonded([addr(ev3), true]), false);
  });

  it('property: over random days, power and proposals, everything paid ≤ payable ≤ the table, never more than the reserve', async () => {
    const { v, drive, reserve } = await miningUnit(parseEther('1'));
    const r = rng(36);
    let epoch = 0n; let total = 0n; let power = 0n;
    for (let i = 0; i < 25; i++) {
      await networkHelpers.time.increase(BigInt(1 + Math.floor(r() * 40)) * DAY);
      const t = await now();
      if (r() < 0.5) power += randBig(r, parseEther('1'));
      const cap = (await v.read.payableAt([t + 60n, power > ((await v.read.maxPower()) as bigint) ? power : await v.read.maxPower()])) as bigint;
      const want = total + randBig(r, cap - total + 1n);
      const next = want > cap ? cap : want;
      epoch += 1n;
      const p: Proposal = { epoch, root: leaf(addr(alice), next), cumulativeTotal: next, proofHash: zeroHash, registryHead: zeroHash, provedPower: power, validUntil: t + DAY };
      await proposeAndFinalize(v, p);
      total = next;
      if (r() < 0.6) { try { await v.write.claim([addr(alice), next, []], as(stranger)); } catch (e) { if (!/NothingToClaim/.test(String(e))) throw e; } }
      const now_ = await now();
      const paid = (await v.read.totalClaimed()) as bigint;
      assert.ok(paid <= ((await v.read.current())[1] as bigint));
      assert.ok(((await v.read.current())[1] as bigint) <= ((await v.read.unlocked([now_])) as bigint));
      assert.ok(reserve - ((await drive.read.balanceOf([v.address])) as bigint) === paid);
    }
  });
});


describe('gas', () => { it('per action', () => { console.log('  gas per action:', Object.fromEntries(Object.entries(gas).map(([k, v]) => [k, Number(v)]))); }); });

void getAddress; void deployer; void stringToHex; void encodeFunctionData; void parseSignature; void randBig;
