/**
 * LockStaking (suite v6): terms of 30/60/90/369 days at 1.0/1.25/1.5/2.5x reward weight,
 * real-yield rewards streamed over 7 days, early exit forfeits the term's rewards and pays 3.69% x the share of the
 * term left, votes = principal. Each rule, and each attack found on StakingVault, is a test.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getAddress, parseEther, type Address } from 'viem';

/* eslint-disable @typescript-eslint/no-explicit-any */
const { viem, networkHelpers } = await network.create();
const W = (await viem.getWalletClients()) as any[];
const [deployer, controller, treasury, alice, bob, carol, slasher] = W;
const as = (w: any) => ({ account: w.account });
const addr = (w: any): Address => getAddress(w.account.address);
const HOUR = 3600n;
const DAY = 86_400n;
const BOUNDS = [HOUR, 90n * DAY, parseEther('369'), parseEther('369000')] as const;
const NODE = parseEther('369');
const EVAL = parseEther('3690');
const T30 = 0, T60 = 1, T90 = 2, T369 = 3;
const near = (a: bigint, b: bigint, tol: bigint, msg: string) => assert.ok((a > b ? a - b : b - a) <= tol, `${msg}: ${a} vs ${b}`);
const time = async (s: bigint | number) => { await networkHelpers.time.increase(Number(s)); };

async function unit() {
  const drive = await viem.deployContract('MockToken');
  const usdc = await viem.deployContract('Mock3009');
  const staking = await viem.deployContract('LockStaking', [
    drive.address, addr(controller), addr(treasury), [usdc.address, drive.address], [...BOUNDS], HOUR, NODE, EVAL, addr(deployer),
  ]);
  await staking.write.finishSetup([[addr(slasher)]]);
  for (const w of [alice, bob, carol, deployer]) {
    await drive.write.mint([addr(w), parseEther('1000000')]);
    await drive.write.approve([staking.address, parseEther('1000000')], as(w));
    await usdc.write.mint([addr(w), 10n ** 15n]);
    await usdc.write.approve([staking.address, 10n ** 15n], as(w));
  }
  return { drive, usdc, staking } as { drive: any; usdc: any; staking: any };
}
const lastId = async (staking: any, who: any) => { const ids = await staking.read.positionsOf([addr(who)]); return ids[ids.length - 1] as bigint; };

describe('LockStaking: terms and weight', () => {
  it('each stake is a position with its term and weight; votes are the principal, never the multiplier; nothing transfers', async () => {
    const { staking } = await unit();
    await staking.write.stake([parseEther('1000'), T369], as(alice));
    await staking.write.stake([parseEther('1000'), T30], as(bob));
    const a = await staking.read.positions([await lastId(staking, alice)]);
    assert.equal(a[5], parseEther('2500'), 'weight 2.5x');
    assert.equal(await staking.read.totalWeight(), parseEther('3500'));
    assert.equal(await staking.read.getVotes([addr(alice)]), parseEther('1000'));
    assert.equal(await staking.read.getVotes([addr(bob)]), parseEther('1000'));
    await assert.rejects(staking.write.transfer([addr(bob), 1n], as(alice)), /Untransferable/);
    await assert.rejects(staking.write.stake([1n, 4], as(alice)), /BadTier/);
    assert.equal(await staking.read.isBonded([addr(alice), false]), true);
  });

  it('a term can only be lengthened, never shortened, and lengthening keeps the earned rewards locked in it', async () => {
    const { usdc, staking } = await unit();
    await staking.write.stake([parseEther('1000'), T60], as(alice));
    const id = await lastId(staking, alice);
    await assert.rejects(staking.write.extend([id, T30], as(alice)), /Shorter/);
    await assert.rejects(staking.write.extend([id, T90], as(bob)), /NotOwner/);
    await staking.write.notifyReward([usdc.address, 7_000_000n], as(deployer));
    await time(7n * DAY);
    await staking.write.extend([id, T369], as(alice));
    assert.equal((await staking.read.positions([id]))[5], parseEther('2500'));
    // what the first week earned is still in the term: not claimable, and forfeited by an early exit
    await staking.write.claimRewards(as(alice));
    assert.equal(await usdc.read.balanceOf([addr(alice)]), 10n ** 15n);
    near(await staking.read.pending([id, usdc.address]), 7_000_000n, 2n, 'the week of rewards is held in the term');
  });
});

describe('LockStaking: rewards', () => {
  it('real income is shared by weight and streamed over 7 days', async () => {
    const { usdc, staking } = await unit();
    await staking.write.stake([parseEther('1000'), T369], as(alice)); // weight 2500
    await staking.write.stake([parseEther('2500'), T30], as(bob)); // weight 2500
    await staking.write.notifyReward([usdc.address, 1_000_000n], as(deployer));
    await time(DAY * 7n / 2n);
    const a = await staking.read.pending([await lastId(staking, alice), usdc.address]);
    near(a, 250_000n, 2_000n, 'half the stream, half of it to alice');
    await time(DAY * 4n);
    near(await staking.read.pending([await lastId(staking, alice), usdc.address]), 500_000n, 2n, 'alice: half by weight');
    near(await staking.read.pending([await lastId(staking, bob), usdc.address]), 500_000n, 2n, 'bob: half by weight');
  });

  it('a term that ended pays out, and the position rolls into 30 days at 1.0x', async () => {
    const { usdc, staking } = await unit();
    await staking.write.stake([parseEther('1000'), T30], as(alice));
    const id = await lastId(staking, alice);
    await staking.write.notifyReward([usdc.address, 700_000n], as(deployer));
    await time(31n * DAY);
    await staking.write.claimRewards(as(alice));
    near((await usdc.read.balanceOf([addr(alice)])) - 10n ** 15n, 700_000n, 2n, 'the term paid out');
    const p = await staking.read.positions([id]);
    assert.equal(p[1], T30);
    assert.equal(p[5], parseEther('1000'));
    assert.ok(p[3] > p[2] && p[3] - p[2] === 30n * DAY, 'a new 30-day term');
  });

  it('anyone may roll an ended 369-day position down to 1.0x, so it does not keep 2.5x after its term', async () => {
    const { staking } = await unit();
    await staking.write.stake([parseEther('1000'), T369], as(alice));
    const id = await lastId(staking, alice);
    await staking.write.poke([[id]], as(bob));
    assert.equal(await staking.read.totalWeight(), parseEther('2500'), 'nothing changes before the end');
    await time(370n * DAY);
    await staking.write.poke([[id]], as(bob));
    assert.equal(await staking.read.totalWeight(), parseEther('1000'));
  });
});

describe('LockStaking: early exit', () => {
  it('leaving early forfeits the term rewards and pays 3.69% x the share of the term left; both go to the other stakers', async () => {
    const { drive, usdc, staking } = await unit();
    await staking.write.stake([parseEther('1000'), T30], as(alice));
    await staking.write.stake([parseEther('1000'), T30], as(bob));
    await staking.write.notifyReward([usdc.address, 1_400_000n], as(deployer));
    await time(15n * DAY); // half the 30-day term; the 7-day stream has ended: 700k each
    const id = await lastId(staking, alice);
    const fee = await staking.read.exitFee([id]);
    near(fee, (parseEther('1000') * 369n) / 20_000n, parseEther('0.01'), 'about 1.845%: 3.69% x half the term left');
    await staking.write.exit([id], as(alice));
    const u = await staking.read.unbonding([addr(alice)]);
    near(u[0], parseEther('1000') - fee, parseEther('0.0001'), 'principal less the fee (one block later) waits the unstake delay');
    assert.equal(await staking.read.getVotes([addr(alice)]), 0n);
    await assert.rejects(staking.write.withdraw(as(alice)), /NotReady/);
    await time(HOUR + 1n);
    await staking.write.withdraw(as(alice));
    // bob, who stayed, gets alice's forfeited USDC and the DRIVE fee, streamed over the next week
    await time(8n * DAY);
    const bobId = await lastId(staking, bob);
    near(await staking.read.pending([bobId, usdc.address]), 1_400_000n, 4n, 'bob: his share and alice forfeited share');
    near(await staking.read.pending([bobId, drive.address]), fee, parseEther('0.0001'), 'bob: the exit fee');
  });

  it('staking just before a payment and leaving right after earns nothing and costs the fee', async () => {
    const { drive, usdc, staking } = await unit();
    await staking.write.stake([parseEther('1000'), T30], as(bob));
    const before = await drive.read.balanceOf([addr(carol)]);
    await staking.write.stake([parseEther('100000'), T369], as(carol));
    await staking.write.notifyReward([usdc.address, 10_000_000n], as(deployer));
    await time(HOUR);
    await staking.write.exit([await lastId(staking, carol)], as(carol));
    await time(2n * HOUR);
    await staking.write.withdraw(as(carol));
    await staking.write.claimRewards(as(carol));
    assert.equal(await usdc.read.balanceOf([addr(carol)]), 10n ** 15n, 'no USDC');
    assert.ok((await drive.read.balanceOf([addr(carol)])) < before, 'paid the exit fee');
  });

  it('leaving after the term costs nothing and keeps the rewards', async () => {
    const { usdc, staking } = await unit();
    await staking.write.stake([parseEther('1000'), T30], as(alice));
    await staking.write.notifyReward([usdc.address, 700_000n], as(deployer));
    await time(30n * DAY);
    const id = await lastId(staking, alice);
    assert.equal(await staking.read.exitFee([id]), 0n);
    await staking.write.exit([id], as(alice));
    assert.equal((await staking.read.unbonding([addr(alice)]))[0], parseEther('1000'));
    await staking.write.claimRewards(as(alice));
    near((await usdc.read.balanceOf([addr(alice)])) - 10n ** 15n, 700_000n, 2n, 'rewards kept');
  });
});

describe('LockStaking: after a term', () => {
  it('a position the keeper rolled on leaves without the fee, but forfeits the unfinished 30 days', async () => {
    const { usdc, staking } = await unit();
    await staking.write.stake([parseEther('1000'), T90], as(alice));
    await staking.write.stake([parseEther('1000'), T30], as(bob));
    const id = await lastId(staking, alice);
    await time(91n * DAY);
    await staking.write.poke([[id]], as(carol)); // the keeper
    await staking.write.notifyReward([usdc.address, 700_000n], as(deployer));
    await time(DAY);
    assert.equal(await staking.read.exitFee([id]), 0n);
    await staking.write.exit([id], as(alice));
    assert.equal((await staking.read.unbonding([addr(alice)]))[0], parseEther('1000'), 'no fee');
    await staking.write.claimRewards(as(alice));
    assert.equal(await usdc.read.balanceOf([addr(alice)]), 10n ** 15n, 'the unfinished period paid nothing');
    assert.equal(await staking.read.pending([id, usdc.address]), 0n, 'a closed position reads 0');
  });

  it('lengthening a term that already ended pays its rewards first, and a chosen term brings the fee back', async () => {
    const { usdc, staking } = await unit();
    await staking.write.stake([parseEther('1000'), T30], as(alice));
    const id = await lastId(staking, alice);
    await staking.write.notifyReward([usdc.address, 700_000n], as(deployer));
    await time(31n * DAY);
    await staking.write.extend([id, T90], as(alice));
    await staking.write.claimRewards(as(alice));
    near((await usdc.read.balanceOf([addr(alice)])) - 10n ** 15n, 700_000n, 2n, 'the ended term paid out');
    assert.ok((await staking.read.exitFee([id])) > 0n, 'a chosen 90-day term');
  });
});

describe('LockStaking: built-in hardening', () => {
  it('a 1-wei first stake and a large reward cannot freeze bonds; the paused stream is paid later', async () => {
    const { drive, staking } = await unit();
    await staking.write.stake([1n, T30], as(carol));
    await staking.write.notifyReward([drive.address, parseEther('1000')], as(carol));
    await time(3n * DAY);
    await staking.write.stake([NODE, T30], as(alice));
    assert.equal(await staking.read.isBonded([addr(alice), false]), true);
    await time(8n * DAY);
    const p = await staking.read.pending([await lastId(staking, alice), drive.address]);
    near(p, parseEther('1000'), parseEther('0.001'), 'the whole reward reached the real stake');
  });

  it('votes are checkpoints, so a stake made after a moment has no votes at that moment', async () => {
    const { staking } = await unit();
    await staking.write.stake([NODE, T30], as(alice));
    await time(10n);
    const t = BigInt((await (await viem.getPublicClient()).getBlock()).timestamp);
    await time(10n);
    await staking.write.stake([NODE, T30], as(bob));
    await time(10n);
    assert.equal(await staking.read.canVoiceAt([addr(alice), t]), true);
    assert.equal(await staking.read.canVoiceAt([addr(bob), t]), false);
    assert.equal(await staking.read.getPastVotes([addr(bob), t]), 0n);
  });

  it('a slash takes 3.69% across positions, keeps their terms, and goes to the treasury; capped at 10% a year', async () => {
    const { drive, staking } = await unit();
    await staking.write.stake([parseEther('1000'), T30], as(alice));
    await staking.write.stake([parseEther('3000'), T369], as(alice));
    const t0 = await drive.read.balanceOf([addr(treasury)]);
    await staking.write.slash([addr(alice), `0x${'01'.repeat(32)}`], as(slasher));
    const taken = (await drive.read.balanceOf([addr(treasury)])) - t0;
    assert.equal(taken, (parseEther('4000') * 369n) / 10_000n);
    assert.equal(await staking.read.balanceOf([addr(alice)]), parseEther('4000') - taken);
    const ids = await staking.read.positionsOf([addr(alice)]);
    const p2 = await staking.read.positions([ids[1]!]);
    assert.equal(p2[5], (p2[4] * 25_000n) / 10_000n, 'weight follows the cut principal');
    for (let i = 0; i < 5; i++) await staking.write.slash([addr(alice), `0x${'01'.repeat(32)}`], as(slasher));
    assert.ok((await drive.read.balanceOf([addr(treasury)])) - t0 <= parseEther('400'), 'at most 10% of 4000 in a year');
    await assert.rejects(staking.write.slash([addr(alice), `0x${'01'.repeat(32)}`], as(bob)), /NotSlasher/);
  });

  it('a slash that takes nothing does not start the 365-day cap window in LockStaking or StakingVault', async () => {
    const { drive, usdc, staking } = await unit();
    const reason = `0x${'01'.repeat(32)}`;
    await staking.write.slash([addr(alice), reason], as(slasher)); // alice has no stake yet
    assert.equal((await staking.read.slashYear([addr(alice)]))[0], 0n, 'no window started');
    await staking.write.stake([parseEther('1000'), T30], as(alice));
    const t0 = await drive.read.balanceOf([addr(treasury)]);
    await staking.write.slash([addr(alice), reason], as(slasher));
    assert.equal((await drive.read.balanceOf([addr(treasury)])) - t0, (parseEther('1000') * 369n) / 10_000n);

    const vault: any = await viem.deployContract('StakingVault', [
      drive.address, addr(controller), addr(treasury), [usdc.address, drive.address], [...BOUNDS], HOUR, NODE, EVAL, addr(deployer),
    ]);
    await vault.write.finishSetup([[addr(slasher)]]);
    await drive.write.approve([vault.address, parseEther('1000000')], as(bob));
    await vault.write.slash([addr(bob), reason], as(slasher)); // bob has no stake yet
    assert.equal((await vault.read.slashYear([addr(bob)]))[0], 0n, 'no window started');
    await vault.write.stake([parseEther('1000')], as(bob));
    const t1 = await drive.read.balanceOf([addr(treasury)]);
    await vault.write.slash([addr(bob), reason], as(slasher));
    assert.equal((await drive.read.balanceOf([addr(treasury)])) - t1, (parseEther('1000') * 369n) / 10_000n);
  });

  it('works where StakingVault worked: FeeVault, MiningVault and the Governor read the same interface', async () => {
    const { staking, usdc, drive } = await unit();
    assert.equal(await staking.read.isRewardToken([usdc.address]), true);
    assert.equal(await staking.read.isRewardToken([drive.address]), true);
    assert.equal(await staking.read.totalSupply(), 0n);
    assert.equal(await staking.read.CLOCK_MODE(), 'mode=timestamp');
  });
});
