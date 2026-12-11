import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { zeroAddress, type Address, type Hex } from 'viem';

const { viem } = await network.create();
const [owner, delegate] = await viem.getWalletClients();
const SET = `0x${'11'.repeat(32)}` as Hex;
const ROOTS = `0x${'22'.repeat(32)}` as Hex;

describe('RepairVault budget token', () => {
  it('refuses the zero address and the vault itself as the budget token, so the setId is not bricked', async () => {
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const vault = await viem.deployContract('RepairVault', [escrow.address]);
    const token = await viem.deployContract('MockToken');
    const now = BigInt((await (await viem.getPublicClient()).getBlock()).timestamp);
    const open = (tokenAddress: Address) =>
      vault.write.open([SET, tokenAddress, 0n, ROOTS, now + 86_400n, 10n, 10n, [delegate!.account.address], false], { account: owner!.account });

    // With amount 0 the pull is skipped, so on the old code both of these opened a budget that could
    // never be funded (balanceOf on the zero address / on the vault reverts) and, budgets never being
    // deleted, blocked this setId for good.
    await assert.rejects(open(zeroAddress), /BadParams/);
    await assert.rejects(open(vault.address), /BadParams/);

    await open(token.address); // the same setId still opens with a real token
    const id = await vault.read.budgetId([owner!.account.address, SET]);
    assert.equal((await vault.read.budgets([id]))[0].toLowerCase(), owner!.account.address.toLowerCase());
  });
});
