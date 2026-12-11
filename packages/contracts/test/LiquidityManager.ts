import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';

const { viem } = await network.create();
const [controller, sink] = await viem.getWalletClients();

describe('LiquidityManager spacing', () => {
  it('a spacing past the uint64 range does not wrap the next opening into the past', async () => {
    const token = await viem.deployContract('MockToken');
    const counter = await viem.deployContract('MockCounter');
    await counter.write.set([1_000n]);
    const manager = await viem.deployContract('LiquidityManager', [
      token.address, controller!.account.address, sink!.account.address, 2n ** 64n,
      [100n, 100n, 100n, 100n], [0n, 1n, 2n, 3n], [counter.address],
    ]);
    await token.write.mint([manager.address, 400n]);
    await manager.write.release();
    const [ok, , , opensAt] = await manager.read.status();
    assert.equal(ok, false);
    assert.equal(opensAt, 2n ** 64n - 1n);
    await assert.rejects(manager.write.release(), /TooSoon/);
  });
});
