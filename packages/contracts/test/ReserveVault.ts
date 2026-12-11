import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';

const { viem } = await network.create();
const [controller, alice, next] = await viem.getWalletClients();
const ref = `0x${'11'.repeat(32)}` as const;

describe('ReserveVault self-reference', () => {
  it('refuses itself as controller and as payee, so the vault cannot brick or burn its ceiling', async () => {
    const token = await viem.deployContract('MockToken');
    const vault = await viem.deployContract('ReserveVault', [
      token.address, 1_000n, 0n, 0n, 0n, 0n, 0n, controller!.account.address,
    ]);
    await token.write.mint([vault.address, 1_000n]);
    await assert.rejects(vault.write.setController([vault.address]), /ZeroAddress/);
    await assert.rejects(vault.write.pay([vault.address, 400n, ref]), /ZeroAddress/);
    assert.equal(await vault.read.spent(), 0n);
    await vault.write.pay([alice!.account.address, 400n, ref]);
    assert.equal(await token.read.balanceOf([alice!.account.address]), 400n);
    await vault.write.setController([next!.account.address]);
    assert.equal((await vault.read.controller()).toLowerCase(), next!.account.address.toLowerCase());
  });
});
