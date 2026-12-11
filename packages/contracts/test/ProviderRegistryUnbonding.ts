import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { zeroAddress } from 'viem';

const { viem } = await network.create();

describe('ProviderRegistry unbonding period', () => {
  it('refuses a zero unbonding period, so the bond cannot be pulled back at once', async () => {
    const token = await viem.deployContract('MockToken');
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);

    // On the old code this deployed: requestExit set exitAt to the current
    // timestamp and withdraw returned the whole bond in the next block,
    // leaving no window in which a failed deal could be slashed.
    await assert.rejects(
      viem.deployContract('ProviderRegistry', [token.address, 100n, 0n, escrow.address, 1000]),
      /BadParams/,
    );

    const registry = await viem.deployContract('ProviderRegistry', [token.address, 100n, 604_800n, escrow.address, 1000]);
    assert.equal(await registry.read.UNBONDING_SECONDS(), 604_800n);
  });
});
