/**
 * Fixes for findings of a security review of the economy contracts. Each test is the
 * finding's exploit, run on a fresh chain: it must fail before the fix and pass after.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getAddress, parseEther, type Address } from 'viem';

/* eslint-disable @typescript-eslint/no-explicit-any */
const { viem, networkHelpers } = await network.create();
const W = (await viem.getWalletClients()) as any[];
const [deployer, controller, treasury, attacker, alice] = W;
const as = (w: any) => ({ account: w.account });
const addr = (w: any): Address => getAddress(w.account.address);
const HOUR = 3600n;
const DAY = 86_400n;
const BOUNDS = [HOUR, 90n * DAY, parseEther('369'), parseEther('369000')] as const;
const NODE = parseEther('3690');
const EVAL = parseEther('36900');

async function stakingUnit() {
  const drive = await viem.deployContract('MockToken');
  const usdc = await viem.deployContract('Mock3009');
  const staking = await viem.deployContract('StakingVault', [
    drive.address, addr(controller), addr(treasury), [usdc.address, drive.address], [...BOUNDS], 369n * HOUR, NODE, EVAL, addr(deployer),
  ]);
  for (const w of [attacker, alice]) {
    await drive.write.mint([addr(w), parseEther('1000000')]);
    await drive.write.approve([staking.address, parseEther('1000000')], as(w));
  }
  return { drive, usdc, staking };
}

describe('the reward accumulator cannot be blown up by a first staker of one wei', () => {
  it('a 1-wei first stake and a large reward leave a node bond stakeable, and the reward is not lost', async () => {
    const { drive, staking } = await stakingUnit();
    // the exploit: stake 1 wei while nothing else is staked, then share a large reward over that 1 wei
    await staking.write.stake([1n], as(attacker));
    await staking.write.notifyReward([drive.address, parseEther('1000')], as(attacker));
    // before the fix: accPerShare = 1000e18 * 1e36 / 1 = 1e57, and any balance above ~115.8 DRIVE overflowed
    await staking.write.stake([NODE], as(alice));
    assert.equal(await staking.read.isBonded([addr(alice), false]), true);
    // the reward waited (carried) until a real stake existed, and goes to the stakers from then on
    await staking.write.notifyReward([drive.address, 1n], as(attacker));
    const pending = await staking.read.pendingReward([drive.address, addr(alice)]);
    assert.ok(pending > parseEther('999'), `alice should get almost all of the carried reward, got ${pending}`);
    const attackerShare = await staking.read.pendingReward([drive.address, addr(attacker)]);
    assert.ok(attackerShare < parseEther('0.001'), `the 1-wei staker must not take the pool, got ${attackerShare}`);
  });
});

describe('one bond cannot vote on the same board proposal from many wallets', () => {
  it('a stake made after a proposal opened has no voice on it, so rotating one bond through new wallets votes once', async () => {
    const { drive, staking } = await stakingUnit();
    const [, gov, steward, , , walletB] = W;
    const KERNEL = `0x${'ab'.repeat(32)}` as const;
    const board = await viem.deployContract('KernelBoard', [addr(gov), addr(steward), KERNEL, 3n, 30 * 86_400, 3 * 86_400, 3600, 1, '']);
    await board.write.setParams([3 * 86_400, 3600, 1, staking.address], as(gov));
    await staking.write.setParams([HOUR, NODE, EVAL], as(controller)); // the 1-hour unstake delay the testnet ran
    // wallet A has the bond before the founding proposals open... (here: before any vote is counted)
    await staking.write.stake([NODE], as(alice));
    const testClient = await viem.getTestClient();
    await testClient.increaseTime({ seconds: 10 });
    await testClient.mine({ blocks: 1 });
    // a community proposal opens now; A (staked before it) votes
    await board.write.propose([0, 'Raise the faucet', 'One more DRIVE a day.'], as(alice));
    const id = (await board.read.count()) - 1n;
    await testClient.increaseTime({ seconds: 5 });
    await testClient.mine({ blocks: 1 });
    await board.write.vote([id, 1], as(alice));
    // the rotation: unstake, wait the delay, withdraw, move the DRIVE to wallet B, stake again, vote again
    await staking.write.requestUnstake([NODE], as(alice));
    await testClient.increaseTime({ seconds: 3601 });
    await testClient.mine({ blocks: 1 });
    await staking.write.withdraw(as(alice));
    await drive.write.transfer([addr(walletB), NODE], as(alice));
    await drive.write.approve([staking.address, NODE], as(walletB));
    await staking.write.stake([NODE], as(walletB));
    await testClient.increaseTime({ seconds: 5 });
    await testClient.mine({ blocks: 1 });
    await assert.rejects(board.write.vote([id, 1], as(walletB)), /NoVoice/);
    // a proposal opened after B's stake: B has a voice there
    await board.write.propose([0, 'Next one', 'A later proposal.'], as(walletB));
    const later = (await board.read.count()) - 1n;
    await testClient.increaseTime({ seconds: 5 });
    await testClient.mine({ blocks: 1 });
    await board.write.vote([later, 1], as(walletB));
  });
});

describe('switching the gate during an open vote keeps the voice of stakes made before the switch', () => {
  it('founding proposals opened before the gate: a stake made before the switch votes, one made after does not', async () => {
    const { staking } = await stakingUnit();
    const [, gov, steward, , , , late] = W;
    const KERNEL = `0x${'cd'.repeat(32)}` as const;
    const board = await viem.deployContract('KernelBoard', [addr(gov), addr(steward), KERNEL, 3n, 30 * 86_400, 3 * 86_400, 3600, 1, '']);
    const testClient = await viem.getTestClient();
    await staking.write.stake([NODE], as(alice));
    await testClient.increaseTime({ seconds: 10 }); await testClient.mine({ blocks: 1 });
    await board.write.setParams([3 * 86_400, 3600, 1, staking.address], as(gov));
    await testClient.increaseTime({ seconds: 10 }); await testClient.mine({ blocks: 1 });
    await board.write.vote([0n, 1], as(alice));
    const drive = await viem.getContractAt('MockToken', await staking.read.drive());
    await drive.write.mint([addr(late), NODE]);
    await drive.write.approve([staking.address, NODE], as(late));
    await staking.write.stake([NODE], as(late));
    await testClient.increaseTime({ seconds: 10 }); await testClient.mine({ blocks: 1 });
    await assert.rejects(board.write.vote([0n, 1], as(late)), /NoVoice/);
  });
});

describe('a provider cannot slash itself through its own deals to take its bond back', () => {
  it('self-deals failed and self-slashed return the provider at most the caller bounty, never the owner share', async () => {
    const [, , , , , , , provider] = W;
    const token = await viem.deployContract('MockToken');
    const escrow = await viem.deployContract('StorageEscrow', [0n, '0x0000000000000000000000000000000000000000', '0x0000000000000000000000000000000000000000']);
    const registry = await viem.deployContract('ProviderRegistry', [token.address, 100n, 7n * 86_400n, escrow.address, 2000]);
    await token.write.mint([addr(provider), 10_000n]);
    await token.write.approve([registry.address, 10_000n], as(provider));
    await token.write.approve([escrow.address, 10_000n], as(provider));
    await registry.write.register(['/ip4/203.0.113.9/tcp/4001/p2p/12D3KooWSelf', 1n, 2000, '0x4445', 1000n], as(provider));
    await networkHelpers.mine(2);
    let slashedTotal = 0n;
    let recovered = 0n;
    for (let i = 0; i < 3; i++) {
      // the provider is the deal's owner too, and never proves it
      await escrow.write.createDeal([addr(provider), token.address, `0x${String(i + 1).padStart(2, '0').repeat(32)}` as `0x${string}`, 4n, 4n, 10n, 10n, 0n, 2], as(provider));
      const id = await escrow.read.dealCount();
      await escrow.write.acceptDeal([id], as(provider));
      await networkHelpers.mine(25);
      await escrow.write.settle([id, 10n], as(provider));
      assert.equal((await escrow.read.deals([id]))[13], 2, 'the self-deal failed');
      const stake = (await registry.read.providerOf([addr(provider)])).stake;
      const held = await token.read.balanceOf([addr(provider)]);
      await registry.write.slash([addr(provider), id], as(provider));
      slashedTotal += stake - (await registry.read.providerOf([addr(provider)])).stake;
      recovered += (await token.read.balanceOf([addr(provider)])) - held; // what this slash call itself paid it
    }
    assert.ok(slashedTotal > 0n);
    // escrow refunds the provider's own deposits; from the registry it may get back only the 10% caller bounty
    assert.ok(recovered <= slashedTotal / 10n + 1n, `recovered ${recovered} of ${slashedTotal} slashed`);
  });
});
