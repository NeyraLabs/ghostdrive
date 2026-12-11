import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { buildClaimsTree } from '../../protocol/src/miningClaims.ts';

const { viem } = await network.create();
const [owner, awarder, alice, bob, stranger] = await viem.getWalletClients();
const E = 10n ** 18n;

async function setup() {
  const token = await viem.deployContract('TestDRIVE', [owner!.account.address]);
  const rewards = await viem.deployContract('TestnetRewards', [token.address, owner!.account.address, awarder!.account.address]);
  await token.write.transfer([rewards.address, 100_000n * E], { account: owner!.account });
  return { token, rewards };
}

describe('TestnetRewards', () => {
  it('pays the cumulative amount once, then only the growth of a later root', async () => {
    const { token, rewards } = await setup();
    const a = alice!.account.address, b = bob!.account.address;
    const t1 = buildClaimsTree(new Map([[a, 36n * E], [b, 405n * E]]));
    await rewards.write.setRoot([t1.root, t1.total], { account: awarder!.account });
    await rewards.write.claim([a, 36n * E, t1.proof(a)], { account: stranger!.account }); // anyone may send it
    assert.equal(await token.read.balanceOf([a]), 36n * E);
    await assert.rejects(rewards.write.claim([a, 36n * E, t1.proof(a)]), /NothingToClaim/);

    // Alice reaches ring II: her cumulative grows to 36 + 369.
    const t2 = buildClaimsTree(new Map([[a, 405n * E], [b, 405n * E]]));
    await rewards.write.setRoot([t2.root, t2.total], { account: awarder!.account });
    await rewards.write.claim([a, 405n * E, t2.proof(a)]);
    assert.equal(await token.read.balanceOf([a]), 405n * E);
    await rewards.write.claim([b, 405n * E, t2.proof(b)]);
    assert.equal(await rewards.read.claimed([b]), 405n * E);
  });

  it('refuses a wrong amount, a wrong proof and a root from anyone but the awarder', async () => {
    const { rewards } = await setup();
    const a = alice!.account.address;
    const t = buildClaimsTree(new Map([[a, 36n * E], [bob!.account.address, 1n * E]]));
    await assert.rejects(rewards.write.setRoot([t.root, t.total], { account: stranger!.account }), /NotAwarder/);
    await rewards.write.setRoot([t.root, t.total], { account: awarder!.account });
    await assert.rejects(rewards.write.claim([a, 37n * E, t.proof(a)]), /InvalidProof/);
    await assert.rejects(rewards.write.claim([a, 36n * E, t.proof(bob!.account.address)]), /InvalidProof/);
  });

  it('owner pauses and hands over in two steps; only the owner names the awarder', async () => {
    const { rewards } = await setup();
    const a = alice!.account.address;
    const t = buildClaimsTree(new Map([[a, 36n * E], [bob!.account.address, 1n * E]]));
    await rewards.write.setRoot([t.root, t.total], { account: awarder!.account });
    await assert.rejects(rewards.write.pause({ account: stranger!.account }), /OwnableUnauthorizedAccount/);
    await rewards.write.pause({ account: owner!.account });
    await assert.rejects(rewards.write.claim([a, 36n * E, t.proof(a)]), /EnforcedPause/);
    await rewards.write.unpause({ account: owner!.account });
    await rewards.write.claim([a, 36n * E, t.proof(a)]);

    await assert.rejects(rewards.write.setAwarder([stranger!.account.address], { account: stranger!.account }), /OwnableUnauthorizedAccount/);
    await rewards.write.transferOwnership([bob!.account.address], { account: owner!.account });
    assert.equal((await rewards.read.owner()).toLowerCase(), owner!.account.address.toLowerCase()); // not yet
    await rewards.write.acceptOwnership({ account: bob!.account });
    assert.equal((await rewards.read.owner()).toLowerCase(), bob!.account.address.toLowerCase());
    await rewards.write.setAwarder([stranger!.account.address], { account: bob!.account });
    assert.equal((await rewards.read.awarder()).toLowerCase(), stranger!.account.address.toLowerCase());
  });

  it('refuses a zero root, which would wipe the published claims', async () => {
    const { rewards } = await setup();
    const a = alice!.account.address;
    const t = buildClaimsTree(new Map([[a, 36n * E], [bob!.account.address, 1n * E]]));
    await rewards.write.setRoot([t.root, t.total], { account: awarder!.account });

    const zeroRoot = `0x${'0'.repeat(64)}` as const;
    await assert.rejects(rewards.write.setRoot([zeroRoot, 123n], { account: awarder!.account }), /ZeroRoot/);
    assert.equal((await rewards.read.root()).toLowerCase(), t.root.toLowerCase());
    assert.equal(await rewards.read.declaredTotal(), t.total);
  });
});
