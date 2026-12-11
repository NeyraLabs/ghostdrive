import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { zeroAddress } from 'viem';

const { viem } = await network.create();
const [deployer] = await viem.getWalletClients();

describe('DriveTimelock delay', () => {
  it('refuses a zero minimum delay, which would make the timelock no timelock at all', async () => {
    // OpenZeppelin's TimelockController stores minDelay unchecked; at 0 a queued operation is
    // executable in the same block, so the 3-day (9-day high-risk) review window disappears.
    await assert.rejects(
      viem.deployContract('DriveTimelock', [0n, [], [zeroAddress], deployer!.account.address]),
      /ZeroMinDelay/,
    );

    const timelock = await viem.deployContract('DriveTimelock', [259_200n, [], [zeroAddress], deployer!.account.address]);
    assert.equal(await timelock.read.getMinDelay(), 259_200n);
  });
});
