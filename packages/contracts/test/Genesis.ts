import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { stringToHex } from 'viem';

const { viem } = await network.create();
const [distributor] = await viem.getWalletClients();
const label = (s: string) => stringToHex(s, { size: 32 });

describe('Genesis table', () => {
  it('refuses duplicate row labels, so one named share cannot be paid to two vaults', async () => {
    await assert.rejects(
      viem.deployContract('Genesis', [[label('treasury'), label('treasury')], [60n, 40n], 100n, distributor!.account.address]),
      /BadTable/,
    );
    const genesis = await viem.deployContract('Genesis', [[label('treasury'), label('reserve')], [60n, 40n], 100n, distributor!.account.address]);
    assert.equal(await genesis.read.total(), 100n);
  });
});
