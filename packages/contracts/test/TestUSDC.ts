import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';

const { viem } = await network.create();
const [alice] = await viem.getWalletClients();

describe('TestUSDC', () => {
  it('refuses a zero-amount faucet call instead of minting nothing and emitting Fauceted', async () => {
    const usdc = await viem.deployContract('TestUSDC');
    await assert.rejects(usdc.write.faucet([alice.account.address, 0n]), /ZeroAmount/);
    assert.equal(await usdc.read.balanceOf([alice.account.address]), 0n);
    await usdc.write.faucet([alice.account.address, 1_000_000n]);
    assert.equal(await usdc.read.balanceOf([alice.account.address]), 1_000_000n);
  });
});
