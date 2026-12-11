import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { zeroAddress } from 'viem';

const { viem } = await network.create();
const [deployer, guardian] = await viem.getWalletClients();

describe('DriveGovernor guardian', () => {
  it('refuses a zero guardian, which would silently drop the proposal veto', async () => {
    const token = await viem.deployContract('TestDRIVE', [deployer!.account.address]);
    const timelock = await viem.deployContract('DriveTimelock', [259_200n, [], [zeroAddress], deployer!.account.address]);
    const deploy = (guardian_: `0x${string}`) =>
      viem.deployContract('DriveGovernor', [token.address, timelock.address, 1, 10, 0n, 100n, guardian_]);

    // OpenZeppelin's _setProposalGuardian stores the address unchecked; at zero there is no
    // guardian veto and each proposer can cancel their own proposal instead.
    await assert.rejects(deploy(zeroAddress), /ZeroGuardian/);

    const governor = await deploy(guardian!.account.address);
    assert.equal((await governor.read.proposalGuardian()).toLowerCase(), guardian!.account.address.toLowerCase());
  });
});
