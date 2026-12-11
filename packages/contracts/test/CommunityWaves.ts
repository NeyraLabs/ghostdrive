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

describe('community wave tree', () => {
  it('refuses a zero-address row, which could never claim but would count against the lifetime cap', () => {
    assert.throws(
      () => buildWaveTree(1n, new Map<string, bigint>([[zeroAddress, 5n], ['0x1111111111111111111111111111111111111111', 5n]])),
      /zero address/);
    // a zero-amount row is dropped before the check, so it does not refuse the wave
    assert.equal(buildWaveTree(1n, new Map<string, bigint>([[zeroAddress, 0n], ['0x1111111111111111111111111111111111111111', 5n]])).total, 5n);
  });
});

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
