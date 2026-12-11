import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';

const { viem } = await network.create();
const [beneficiary] = await viem.getWalletClients();

describe('ContributorVesting duration', () => {
  it('refuses a zero duration, which would vest everything at the start', async () => {
    const start = 1_800_000_000n;
    // With duration 0 the only cliff OpenZeppelin accepts is 0, and then end == start, so the
    // whole allocation is vested the moment vesting begins instead of linearly after a cliff.
    await assert.rejects(
      viem.deployContract('ContributorVesting', [beneficiary!.account.address, start, 0n, 0n]),
      /ZeroDuration/,
    );

    const vesting = await viem.deployContract('ContributorVesting', [beneficiary!.account.address, start, 100n, 10n]);
    assert.equal(await vesting.read.duration(), 100n);
  });
});
