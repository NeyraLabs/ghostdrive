import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { toHex, type Hex } from 'viem';

const { viem, networkHelpers } = await network.create();
const [alice, other, guard] = await viem.getWalletClients();
type Wallet = NonNullable<typeof alice>;
type Names = Awaited<ReturnType<typeof viem.deployContract<'GhostNames'>>>;

const ID: Hex = toHex(new Uint8Array(32).fill(1));
const ZERO: Hex = `0x${'0'.repeat(64)}`;
const SIG: Hex = toHex(new Uint8Array(64).fill(7));
const SALT: Hex = toHex(new Uint8Array(32).fill(101));

async function claimWithGuardian(names: Names, who: Wallet, guardian: Hex): Promise<void> {
  const c = await names.read.commitment(['alice', ID, who.account.address, SALT]);
  await names.write.commit([c], { account: who.account });
  await networkHelpers.time.increase(61);
  await names.write.registerWithGuardian(['alice', ID, ZERO, SIG, SALT, guardian], { account: who.account });
}

describe('GhostNames self-transfer', () => {
  it('refuses handing a name to the contract itself, by transfer or by recovery', async () => {
    const names = await viem.deployContract('GhostNames');
    await claimWithGuardian(names, alice!, guard!.account.address);
    // The contract can never act as owner (it never calls itself), and executing a
    // transfer also clears the guardian, so the name would be locked here for good.
    await assert.rejects(
      names.write.proposeTransfer(['alice', names.address], { account: alice!.account }), /NotOwner/);
    await assert.rejects(
      names.write.proposeRecovery(['alice', names.address], { account: guard!.account }), /NotOwner/);
    // a real new owner is still proposed exactly as before
    await names.write.proposeTransfer(['alice', other!.account.address], { account: alice!.account });
    assert.equal((await names.read.pendingOf([await names.read.nameHash(['alice'])])).kind, 1);
  });
});
