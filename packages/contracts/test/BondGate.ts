import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';

const { viem } = await network.create();
const [controller, treasury, alice, stranger] = await viem.getWalletClients();
const as = (w: typeof alice) => ({ account: w!.account });

describe('isBonded with a zero bond', () => {
  it('an empty wallet is not bonded when the bond is zero, in either staking contract', async () => {
    const drive = await viem.deployContract('MockToken');
    // Bounds allow a zero bond and the params start there: balance >= 0 held for everyone before,
    // so MiningVaultV4's bonded-evaluator and bonded-claimant gates waved empty wallets through.
    const args = [drive.address, controller!.account.address, treasury!.account.address, [], [0n, 2_592_000n, 0n, 1_000n], 0n, 0n, 0n, controller!.account.address] as const;
    const staking = await viem.deployContract('StakingVault', [...args] as never);
    const lock = await viem.deployContract('LockStaking', [...args] as never);
    for (const v of [staking, lock]) {
      assert.equal(await v.read.isBonded([stranger!.account.address, false]), false);
      assert.equal(await v.read.isBonded([stranger!.account.address, true]), false);
      assert.equal(await v.read.canVoice([stranger!.account.address]), false);
    }
    // A real bond still bonds exactly the wallets that stake it.
    await staking.write.setParams([0n, 100n, 100n]);
    await lock.write.setParams([0n, 100n, 100n]);
    await drive.write.mint([alice!.account.address, 200n]);
    await drive.write.approve([staking.address, 100n], as(alice));
    await drive.write.approve([lock.address, 100n], as(alice));
    await staking.write.stake([100n], as(alice));
    await lock.write.stake([100n, 0], as(alice));
    for (const v of [staking, lock]) {
      assert.equal(await v.read.isBonded([alice!.account.address, false]), true);
      assert.equal(await v.read.isBonded([stranger!.account.address, false]), false);
    }
  });
});
