import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { zeroAddress, type Hex } from 'viem';

const { viem, networkHelpers } = await network.create();
const [owner, delegate] = await viem.getWalletClients();
const SET = `0x${'11'.repeat(32)}` as Hex;
const ROOTS = `0x${'22'.repeat(32)}` as Hex;

describe('RepairVault extend', () => {
  it('refuses an extension that is still in the past, and still allows renewing an expired budget', async () => {
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const vault = await viem.deployContract('RepairVault', [escrow.address]);
    const token = await viem.deployContract('MockToken');
    const start = BigInt((await (await viem.getPublicClient()).getBlock()).timestamp);
    await vault.write.open([SET, token.address, 0n, ROOTS, start + 3_600n, 10n, 10n, [delegate!.account.address], false], { account: owner!.account });
    const id = await vault.read.budgetId([owner!.account.address, SET]);

    await networkHelpers.time.increase(7_200); // the budget expired an hour ago
    // Later than the recorded expiry, but already past: on the old code this succeeded and emitted
    // Extended while the budget stayed expired and every repair kept reverting Expired.
    await assert.rejects(vault.write.extend([id, start + 5_400n], { account: owner!.account }), /BadParams/);
    assert.equal((await vault.read.budgets([id]))[3], start + 3_600n);

    const now = BigInt((await (await viem.getPublicClient()).getBlock()).timestamp);
    await vault.write.extend([id, now + 3_600n], { account: owner!.account }); // a real renewal still works
    assert.equal((await vault.read.budgets([id]))[3], now + 3_600n);
  });
});
