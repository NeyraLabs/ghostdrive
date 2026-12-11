import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { zeroAddress } from 'viem';
import { buildWaveTree } from '../scripts/lib/waves.ts';

const { viem } = await network.create();
const [admin, publisher, guardian, next, stranger] = await viem.getWalletClients();

async function waves() {
  const token = await viem.deployContract('MockToken');
  return viem.deployContract('CommunityWaves', [
    token.address, 1_000_000n, 0n, 86_400n, 3_600n, admin!.account.address, publisher!.account.address, guardian!.account.address,
  ]);
}

describe('CommunityWaves admin handover', () => {
  it('is two-step: nothing changes until the named admin accepts', async () => {
    const w = await waves();
    await w.write.transferAdmin([next!.account.address], { account: admin!.account });
    assert.equal((await w.read.admin()).toLowerCase(), admin!.account.address.toLowerCase());
    assert.equal((await w.read.pendingAdmin()).toLowerCase(), next!.account.address.toLowerCase());
    await assert.rejects(w.write.acceptAdmin({ account: stranger!.account }), /NotPendingAdmin/);
    await w.write.acceptAdmin({ account: next!.account });
    assert.equal((await w.read.admin()).toLowerCase(), next!.account.address.toLowerCase());
    assert.equal(await w.read.pendingAdmin(), zeroAddress);
  });

  it('a mistyped address can be replaced before it accepts, and only the admin can start a handover', async () => {
    const w = await waves();
    await w.write.transferAdmin([stranger!.account.address], { account: admin!.account });
    await w.write.transferAdmin([next!.account.address], { account: admin!.account });
    await assert.rejects(w.write.acceptAdmin({ account: stranger!.account }), /NotPendingAdmin/);
    await assert.rejects(w.write.transferAdmin([stranger!.account.address], { account: stranger!.account }), /NotAdmin/);
    await assert.rejects(w.write.transferAdmin([zeroAddress], { account: admin!.account }), /ZeroAddress/);
  });
});

describe('community wave tree uint128 bound', () => {
  it('refuses claims that sum past uint128, which publishWave could never encode', () => {
    const a = '0x1111111111111111111111111111111111111111';
    const b = '0x2222222222222222222222222222222222222222';
    // One claim past uint128, and two claims that only sum past it.
    assert.throws(() => buildWaveTree(1n, new Map([[a, 1n << 128n]])), /sum past uint128/);
    assert.throws(() => buildWaveTree(1n, new Map([[a, 1n << 127n], [b, 1n << 127n]])), /sum past uint128/);
    assert.equal(buildWaveTree(1n, new Map([[a, (1n << 128n) - 1n]])).total, (1n << 128n) - 1n);
  });
});
