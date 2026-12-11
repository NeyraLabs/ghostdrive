import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getAddress, type Address } from 'viem';

/* eslint-disable @typescript-eslint/no-explicit-any */
const { viem } = await network.create();
const [deployer, controller, treasury] = (await viem.getWalletClients()) as any[];
const addr = (w: any): Address => getAddress(w.account.address);
const as = (w: any) => ({ account: w.account });
// bounds that would let a delay wrap the uint64 readyAt into the past
const BOUNDS = [0n, 2n ** 64n, 0n, 1_000_000n] as const;
const WRAPPING = 2n ** 64n - 1n;

describe('unstake delay', () => {
  it('StakingVault and LockStaking refuse a delay that wraps readyAt, at deploy and by the controller', async () => {
    const drive = await viem.deployContract('MockToken');
    for (const name of ['StakingVault', 'LockStaking']) {
      const args = (delay: bigint) => [
        drive.address, addr(controller), addr(treasury), [], [...BOUNDS], delay, 0n, 0n, addr(deployer),
      ];
      await assert.rejects(viem.deployContract(name as any, args(WRAPPING) as any), /OutOfBounds/, name);
      const staking: any = await viem.deployContract(name as any, args(3600n) as any);
      assert.equal(await staking.read.unstakeDelay(), 3600n, name);
      await assert.rejects(staking.write.setParams([WRAPPING, 0n, 0n], as(controller)), /OutOfBounds/, name);
      assert.equal(await staking.read.unstakeDelay(), 3600n, name);
    }
  });
});
