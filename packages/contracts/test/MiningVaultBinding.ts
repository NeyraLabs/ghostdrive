import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getAddress, keccak256, zeroAddress, type Address } from 'viem';
import { firstYearTable } from '../../protocol/src/emission.ts';

const { viem } = await network.create();
const [admin, guardian, alice] = await viem.getWalletClients();
const HOUR = 3600n;
const addr = (w: typeof admin): Address => getAddress(w!.account.address);

describe('MiningVault one-way bindings', () => {
  it('refuses an anchor or staking address that does not answer, so proposals cannot brick for ever', async () => {
    const token = await viem.deployContract('MockToken');
    const table = firstYearTable(1_000n);
    const eoa = addr(alice); // no code: latestHead()/isBonded() can never answer
    const base = [token.address, table, 0n, HOUR, addr(admin), addr(guardian), [addr(alice)], 1n] as const;

    // MiningVault: at deploy and in setRegistryAnchor (the binding is one-way either way).
    await assert.rejects(viem.deployContract('MiningVault', [...base, eoa]), /ZeroAddress/);
    const vault = await viem.deployContract('MiningVault', [...base, zeroAddress]);
    await assert.rejects(vault.write.setRegistryAnchor([eoa]), /ZeroAddress/);
    assert.equal(await vault.read.registryAnchor(), zeroAddress);

    // MiningVaultV4: the anchor and the staking vault are immutable constructor bindings.
    await assert.rejects(
      viem.deployContract('MiningVaultV4', [...base, eoa, zeroAddress, 0n]), /ZeroAddress/);
    await assert.rejects(
      viem.deployContract('MiningVaultV4', [...base, zeroAddress, eoa, 0n]), /ZeroAddress/);

    // Real contracts that answer still bind, and zero still means unbound.
    const anchor = await viem.deployContract('RegistryAnchor', [
      keccak256('0x01'), keccak256('0x02'), [addr(alice)], 1n, 1n, addr(admin),
    ]);
    const staking = await viem.deployContract('StakingVault', [
      token.address, addr(admin), addr(admin), [], [0n, 2_592_000n, 0n, 1_000n], 0n, 0n, 0n, addr(admin),
    ]);
    await vault.write.setRegistryAnchor([anchor.address]);
    assert.equal(getAddress(await vault.read.registryAnchor()), getAddress(anchor.address));
    const v4 = await viem.deployContract('MiningVaultV4', [...base, anchor.address, staking.address, 0n]);
    assert.equal(getAddress(await v4.read.registryAnchor()), getAddress(anchor.address));
    assert.equal(getAddress(await v4.read.staking()), getAddress(staking.address));
  });
});
