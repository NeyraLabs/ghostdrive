import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getAddress, stringToHex, type Address } from 'viem';

/* eslint-disable @typescript-eslint/no-explicit-any */
const { viem } = await network.create();
const [deployer, alice] = (await viem.getWalletClients()) as any[];
const addr = (w: any): Address => getAddress(w.account.address);

describe('Genesis recipients', () => {
  it('refuses the token contract itself as a vault, and the table still distributes after', async () => {
    const token = await viem.deployContract('MockToken');
    const genesis = await viem.deployContract('Genesis', [
      [stringToHex('treasury', { size: 32 })], [100n], 100n, addr(deployer),
    ]);
    await token.write.mint([genesis.address, 100n]);
    await assert.rejects(genesis.write.distribute([token.address, [token.address]]), /BadRecipients/);
    assert.equal(await genesis.read.done(), false);
    await genesis.write.distribute([token.address, [addr(alice)]]);
    assert.equal(await token.read.balanceOf([addr(alice)]), 100n);
    assert.equal(await token.read.balanceOf([genesis.address]), 0n);
    assert.equal(await genesis.read.done(), true);
  });
});
