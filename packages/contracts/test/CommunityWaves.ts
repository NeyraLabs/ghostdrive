import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { zeroAddress } from 'viem';
import { waveNumber } from '../scripts/lib/waves.ts';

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

describe('the WAVE a community-wave run builds', () => {
  it('is a positive decimal wave number, not another wave BigInt would spell', () => {
    assert.equal(waveNumber('1'), 1n);
    assert.equal(waveNumber(' 12 '), 12n);
    for (const bad of [undefined, '', '0', '-1', '0x10', '0o17', '0b101', '1e1', '1.5', '+1', 'abc']) {
      assert.throws(() => waveNumber(bad), /WAVE must be a positive decimal/, String(bad));
    }
  });
});
