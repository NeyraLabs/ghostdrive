import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getAddress, keccak256, toHex, zeroAddress, type Address } from 'viem';

const { viem } = await network.create();
const [deployer, governance, steward, next, other, stranger] = await viem.getWalletClients();
const addr = (w: typeof deployer): Address => getAddress(w!.account.address);
const as = (w: typeof deployer) => ({ account: w!.account });
const DAY = 86_400;

describe('KernelBoard steward rotation', () => {
  it('the sitting steward cannot overwrite a replacement named by governance', async () => {
    const board = await viem.deployContract('KernelBoard', [
      addr(governance), addr(steward), keccak256(toHex('founding kernel')), 1n, 30 * DAY, 3 * DAY, 3600, 1, '',
    ]);
    await board.write.proposeSteward([addr(next)], as(governance));
    // Before this, the steward could re-propose itself in the next block and block its replacement for ever.
    await assert.rejects(board.write.proposeSteward([addr(steward)], as(steward)), /StewardPendingByGovernance/);
    assert.equal(getAddress(await board.read.pendingSteward()), addr(next));
    await board.write.acceptStewardship(as(next));
    assert.equal(getAddress(await board.read.steward()), addr(next));
    assert.equal(await board.read.pendingSteward(), zeroAddress);
    assert.equal(await board.read.pendingStewardByGovernance(), false);
    await assert.rejects(board.write.proposeSteward([addr(other)], as(stranger)), /NotSteward/);

    // The steward's own handover is still two-step, and governance can still replace a pending nominee.
    await board.write.proposeSteward([addr(other)], as(next));
    await board.write.proposeSteward([addr(steward)], as(governance));
    await assert.rejects(board.write.acceptStewardship(as(other)), /NotSteward/);
    await board.write.acceptStewardship(as(steward));
    assert.equal(getAddress(await board.read.steward()), addr(steward));
  });
});
