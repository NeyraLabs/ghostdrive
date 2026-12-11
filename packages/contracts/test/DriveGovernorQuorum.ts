import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { zeroAddress } from 'viem';

const { viem } = await network.create();
const [deployer] = await viem.getWalletClients();

describe('DriveGovernor quorum', () => {
  it('refuses a zero quorum, which any single For vote would reach', async () => {
    const token = await viem.deployContract('TestDRIVE', [deployer!.account.address]);
    const timelock = await viem.deployContract('DriveTimelock', [259_200n, [], [zeroAddress], deployer!.account.address]);
    const deploy = (quorumBps: bigint) =>
      viem.deployContract('DriveGovernor', [token.address, timelock.address, 1, 10, 0n, quorumBps, deployer!.account.address]);

    // OpenZeppelin only refuses a numerator above the denominator; at 0, quorum() is 0 and
    // GovernorCountingSimple counts quorum as reached with a single wei voting For.
    await assert.rejects(deploy(0n), /ZeroQuorum/);

    const governor = await deploy(100n); // 1% still deploys
    assert.equal(await governor.read['quorumNumerator']([]), 100n);
  });
});
