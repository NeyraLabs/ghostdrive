import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { zeroAddress } from 'viem';

const { viem, networkHelpers } = await network.create();
const [admin, publisher, guardian, next, stranger] = await viem.getWalletClients();

async function waves() {
  const token = await viem.deployContract('MockToken');
  return viem.deployContract('CommunityWaves', [
    token.address, 1_000_000n, 0n, 86_400n, 3_600n, admin!.account.address, publisher!.account.address, guardian!.account.address,
  ]);
}

describe('CommunityWaves admin handover', () => {
  it('is two-step: nothing changes until the named admin accepts', async () => {
    const w = await waves();
    await w.write.transferAdmin([next!.account.address], { account: admin!.account });
    assert.equal((await w.read.admin()).toLowerCase(), admin!.account.address.toLowerCase());
    assert.equal((await w.read.pendingAdmin()).toLowerCase(), next!.account.address.toLowerCase());
    await assert.rejects(w.write.acceptAdmin({ account: stranger!.account }), /NotPendingAdmin/);
    await w.write.acceptAdmin({ account: next!.account });
    assert.equal((await w.read.admin()).toLowerCase(), next!.account.address.toLowerCase());
    assert.equal(await w.read.pendingAdmin(), zeroAddress);
  });

  it('a mistyped address can be replaced before it accepts, and only the admin can start a handover', async () => {
    const w = await waves();
    await w.write.transferAdmin([stranger!.account.address], { account: admin!.account });
    await w.write.transferAdmin([next!.account.address], { account: admin!.account });
    await assert.rejects(w.write.acceptAdmin({ account: stranger!.account }), /NotPendingAdmin/);
    await assert.rejects(w.write.transferAdmin([stranger!.account.address], { account: stranger!.account }), /NotAdmin/);
    await assert.rejects(w.write.transferAdmin([zeroAddress], { account: admin!.account }), /ZeroAddress/);
  });
});

const DAY = 86_400;

// Wave 1 closed long ago (start is 400 days back, waves last 365 days) and the
// challenge window is 2 days. Single-leaf tree: the root is the claimant's
// leaf and the proof is empty.
async function challengeWaves() {
  const token = await viem.deployContract('MockToken');
  const start = BigInt(await networkHelpers.time.latest()) - BigInt(400 * DAY);
  const w = await viem.deployContract('CommunityWaves', [
    token.address, 1_000_000n, start, BigInt(365 * DAY), BigInt(2 * DAY),
    admin!.account.address, publisher!.account.address, guardian!.account.address,
  ]);
  await token.write.mint([w.address, 1_000_000n]);
  const root = await w.read.leaf([1n, stranger!.account.address, 1_000n]);
  const publish = () => w.write.publishWave([1n, root, 1_000n, 1_000n], { account: publisher!.account });
  const claim = () => w.write.claim([1n, stranger!.account.address, 1_000n, []], { account: stranger!.account });
  return { token, w, publish, claim };
}

describe('CommunityWaves pause freezes the challenge window', () => {
  it('guardian can still veto after a long pause, then a corrected root can be posted', async () => {
    const { w, publish } = await challengeWaves();
    await publish();
    await networkHelpers.time.increase(DAY);
    await w.write.pause({ account: guardian!.account });
    await networkHelpers.time.increase(10 * DAY);
    // Wall time is past the original deadline; the frozen challenge clock is not.
    await w.write.veto([1n], { account: guardian!.account });
    await w.write.unpause({ account: admin!.account });
    const corrected = await w.read.leaf([1n, stranger!.account.address, 500n]);
    await w.write.publishWave([1n, corrected, 500n, 500n], { account: publisher!.account });
  });

  it('claim stays locked for the unexpired remainder after unpause', async () => {
    const { token, w, publish, claim } = await challengeWaves();
    await publish();
    await networkHelpers.time.increase(DAY);
    await w.write.pause({ account: guardian!.account });
    await networkHelpers.time.increase(10 * DAY);
    await w.write.unpause({ account: admin!.account });
    await assert.rejects(claim(), /NotClaimable/);
    await networkHelpers.time.increase(DAY);
    await claim();
    assert.equal(await token.read.balanceOf([stranger!.account.address]), 1_000n);
  });

  it('a wave that matured before the pause claims immediately after unpause', async () => {
    const { w, publish, claim } = await challengeWaves();
    await publish();
    await networkHelpers.time.increase(3 * DAY);
    await w.write.pause({ account: guardian!.account });
    await networkHelpers.time.increase(10 * DAY);
    await w.write.unpause({ account: admin!.account });
    await claim();
  });

  it('repeated pause does not move the pause start or the remaining window', async () => {
    const { w, publish, claim } = await challengeWaves();
    await publish();
    await networkHelpers.time.increase(DAY);
    await w.write.pause({ account: guardian!.account });
    const pausedAt = await w.read.pausedAt();
    await networkHelpers.time.increase(5 * DAY);
    await w.write.pause({ account: guardian!.account });
    assert.equal(await w.read.pausedAt(), pausedAt);
    await networkHelpers.time.increase(5 * DAY);
    await w.write.unpause({ account: admin!.account });
    // Only the 1 unpaused day of the 2-day window has elapsed.
    await assert.rejects(claim(), /NotClaimable/);
    await networkHelpers.time.increase(DAY);
    await claim();
  });
});

