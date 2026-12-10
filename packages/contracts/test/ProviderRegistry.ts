import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { stringToHex, zeroAddress, type Hex } from 'viem';
import { readListings, readReputation, selectProviders } from '../../node/dist/index.js';

const { viem, networkHelpers } = await network.create();
const [deployer, alice, bob, carol, dave] = await viem.getWalletClients();
const publicClient = await viem.getPublicClient();
const DE = stringToHex('DE', { size: 2 });
const SG = stringToHex('SG', { size: 2 });
const UNBONDING = 7n * 24n * 3600n;
const peer = (n: number) => `/ip4/203.0.11${n}.7/tcp/4001/p2p/12D3KooWPeer${n}`;

async function deploy() {
  const token = await viem.deployContract('MockToken');
  const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
  const registry = await viem.deployContract('ProviderRegistry', [token.address, 100n, UNBONDING, escrow.address, 2000]);
  for (const w of [alice, bob, carol]) {
    await token.write.mint([w!.account.address, 1_000n]);
    await token.write.approve([registry.address, 1_000n], { account: w!.account });
  }
  return { token, registry, escrow };
}

describe('ProviderRegistry', () => {
  it('lists providers with a bond and pages through them', async () => {
    const { token, registry } = await deploy();
    await registry.write.register([peer(1), 5n, 2000, DE, 100n], { account: alice!.account });
    await registry.write.register([peer(2), 3n, 500, SG, 300n], { account: bob!.account });
    assert.equal(await registry.read.listedCount(), 2n);
    const [addrs, info] = await registry.read.listedPage([0n, 10n]);
    assert.deepEqual(addrs.map((a) => a.toLowerCase()), [alice!.account.address, bob!.account.address].map((a) => a.toLowerCase()));
    assert.equal(info[1]!.endpoint, peer(2));
    assert.equal(info[1]!.stake, 300n);
    assert.equal(info[0]!.region, DE);
    assert.equal(await token.read.balanceOf([registry.address]), 400n);
    const [, second] = await registry.read.listedPage([1n, 10n]);
    assert.equal(second.length, 1);
    const [, none] = await registry.read.listedPage([5n, 10n]);
    assert.equal(none.length, 0);
    // Extreme paging parameters clamp instead of reverting on offset + limit overflow.
    const MAX = 2n ** 256n - 1n;
    const [all] = await registry.read.listedPage([0n, MAX]);
    assert.equal(all.length, 2);
    const [, tail] = await registry.read.listedPage([1n, MAX]);
    assert.equal(tail.length, 1);
    const [, past] = await registry.read.listedPage([MAX, 1n]);
    assert.equal(past.length, 0);
    const [, pastBoth] = await registry.read.listedPage([MAX, MAX]);
    assert.equal(pastBoth.length, 0);
  });

  it('rejects a bond below the minimum, empty or oversized endpoints, zero capacity and double registration', async () => {
    const { registry } = await deploy();
    await assert.rejects(registry.write.register([peer(1), 5n, 2000, DE, 99n], { account: alice!.account }), /BadParams/);
    await assert.rejects(registry.write.register(['', 5n, 2000, DE, 100n], { account: alice!.account }), /BadParams/);
    await assert.rejects(registry.write.register(['/'.repeat(257), 5n, 2000, DE, 100n], { account: alice!.account }), /BadParams/);
    await assert.rejects(registry.write.register([peer(1), 5n, 0, DE, 100n], { account: alice!.account }), /BadParams/);
    await registry.write.register([peer(1), 5n, 2000, DE, 100n], { account: alice!.account });
    await assert.rejects(registry.write.register([peer(1), 5n, 2000, DE, 100n], { account: alice!.account }), /AlreadyRegistered/);
  });

  it('updates a listing and adds stake; strangers cannot', async () => {
    const { registry } = await deploy();
    await registry.write.register([peer(1), 5n, 2000, DE, 100n], { account: alice!.account });
    await registry.write.update([peer(3), 4n, 3000, SG], { account: alice!.account });
    await registry.write.addStake([50n], { account: alice!.account });
    const p = await registry.read.providerOf([alice!.account.address]);
    assert.equal(p.endpoint, peer(3));
    assert.equal(p.pricePerGiBEpoch, 4n);
    assert.equal(p.stake, 150n);
    await assert.rejects(registry.write.update([peer(1), 1n, 1, DE], { account: carol!.account }), /NotRegistered/);
    await assert.rejects(registry.write.addStake([1n], { account: carol!.account }), /NotRegistered/);
  });

  it('exit unlists at once and releases the bond only after unbonding', async () => {
    const { token, registry } = await deploy();
    await registry.write.register([peer(1), 5n, 2000, DE, 100n], { account: alice!.account });
    await registry.write.register([peer(2), 5n, 2000, DE, 100n], { account: bob!.account });
    await registry.write.register([peer(3), 5n, 2000, DE, 100n], { account: carol!.account });
    await registry.write.requestExit({ account: alice!.account });
    assert.equal(await registry.read.listedCount(), 2n);
    const [addrs] = await registry.read.listedPage([0n, 10n]);
    assert.ok(!addrs.map((a) => a.toLowerCase()).includes(alice!.account.address.toLowerCase()));
    await assert.rejects(registry.write.update([peer(1), 1n, 1, DE], { account: alice!.account }), /Exiting/);
    await assert.rejects(registry.write.withdraw({ account: alice!.account }), /StillBonded/);
    await assert.rejects(registry.write.withdraw({ account: bob!.account }), /StillBonded/); // never asked to exit
    await networkHelpers.time.increase(Number(UNBONDING));
    const before = await token.read.balanceOf([alice!.account.address]);
    await registry.write.withdraw({ account: alice!.account });
    assert.equal((await token.read.balanceOf([alice!.account.address])) - before, 100n);
    await assert.rejects(registry.write.withdraw({ account: alice!.account }), /NotRegistered/);
    // A provider may list again after leaving.
    await registry.write.register([peer(1), 5n, 2000, DE, 100n], { account: alice!.account });
    assert.equal(await registry.read.listedCount(), 3n);
  });

  it('refuses a zero token or zero minimum stake at deployment', async () => {
    const token = await viem.deployContract('MockToken');
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    await assert.rejects(viem.deployContract('ProviderRegistry', [zeroAddress, 100n, UNBONDING, escrow.address, 1000]));
    await assert.rejects(viem.deployContract('ProviderRegistry', [token.address, 0n, UNBONDING, escrow.address, 1000]));
    await assert.rejects(viem.deployContract('ProviderRegistry', [token.address, 100n, UNBONDING, zeroAddress, 1000]));
    await assert.rejects(viem.deployContract('ProviderRegistry', [token.address, 100n, UNBONDING, escrow.address, 0]));
    await assert.rejects(viem.deployContract('ProviderRegistry', [token.address, 100n, UNBONDING, escrow.address, 10_001]));
    void deployer;
  });

  it('market: listings from the registry and reputation from escrow events drive provider selection', async () => {
    const { token, registry, escrow } = await deploy();
    await token.write.mint([dave!.account.address, 10_000n]);
    await token.write.approve([escrow.address, 10_000n], { account: dave!.account });
    await registry.write.register([peer(1), 5n, 2000, DE, 100n], { account: alice!.account });
    await registry.write.register([peer(2), 1n, 2000, SG, 100n], { account: bob!.account });   // cheapest, but will fail a deal
    await registry.write.register([peer(3), 6n, 2000, SG, 100n], { account: carol!.account });

    // Bob takes a deal and never proves: two missed epochs fail it.
    await escrow.write.createDeal([bob!.account.address, token.address, `0x${'11'.repeat(32)}` as Hex, 4n, 4n, 10n, 10n, 0n, 2], { account: dave!.account });
    const id = await escrow.read.dealCount();
    await escrow.write.acceptDeal([id], { account: bob!.account });
    await networkHelpers.mine(25);
    await escrow.write.settle([id, 10n], { account: dave!.account });

    const listings = await readListings(publicClient as never, registry.address);
    assert.equal(listings.length, 3);
    assert.deepEqual(listings.map((l) => l.region).sort(), ['DE', 'SG', 'SG']);
    const rep = await readReputation(publicClient as never, escrow.address);
    assert.deepEqual(rep.get(bob!.account.address.toLowerCase()), { proven: 0, failed: 1 });

    const picked = selectProviders(listings, rep, { count: 2, shardGiB: 1 });
    assert.deepEqual(picked.map((p) => p.address.toLowerCase()).sort(),
      [alice!.account.address, carol!.account.address].map((a) => a.toLowerCase()).sort());
  });

  it('slashes a bond once per failed deal: the caller gets a bounty, the rest is burnt (never to the deal owner)', async () => {
    const { token, registry, escrow } = await deploy();
    await token.write.mint([dave!.account.address, 10_000n]);
    await token.write.approve([escrow.address, 10_000n], { account: dave!.account });
    // Bob accepts a deal before registering: it is not slashable later.
    await escrow.write.createDeal([bob!.account.address, token.address, `0x${'22'.repeat(32)}` as Hex, 4n, 4n, 10n, 10n, 0n, 2], { account: dave!.account });
    const early = await escrow.read.dealCount();
    await escrow.write.acceptDeal([early], { account: bob!.account });
    await networkHelpers.mine(2);
    await registry.write.register([peer(2), 1n, 2000, SG, 150n], { account: bob!.account });
    // Then a deal he accepts and never proves.
    await escrow.write.createDeal([bob!.account.address, token.address, `0x${'11'.repeat(32)}` as Hex, 4n, 4n, 10n, 10n, 0n, 2], { account: dave!.account });
    const id = await escrow.read.dealCount();
    await escrow.write.acceptDeal([id], { account: bob!.account });

    // Not failed yet: nothing to slash.
    await assert.rejects(registry.write.slash([bob!.account.address, id], { account: carol!.account }), /NotSlashable/);
    await networkHelpers.mine(25);
    await escrow.write.settle([id, 10n], { account: dave!.account });
    await escrow.write.settle([early, 10n], { account: dave!.account });
    assert.equal((await escrow.read.deals([id]))[13], 2, 'Failed');

    const ownerBefore = await token.read.balanceOf([dave!.account.address]);
    const callerBefore = await token.read.balanceOf([carol!.account.address]);
    await registry.write.slash([bob!.account.address, id], { account: carol!.account });
    // 20% of 150 = 30: 3 to the caller, 27 burnt (an owner can be the provider's own wallet)
    assert.equal((await registry.read.providerOf([bob!.account.address])).stake, 120n);
    assert.equal((await token.read.balanceOf([carol!.account.address])) - callerBefore, 3n);
    assert.equal((await token.read.balanceOf([dave!.account.address])) - ownerBefore, 0n);
    assert.equal(await token.read.balanceOf(['0x000000000000000000000000000000000000dEaD']), 27n);
    // Once per deal; not for another provider; not for a deal from before registration.
    await assert.rejects(registry.write.slash([bob!.account.address, id], { account: carol!.account }), /NotSlashable/);
    await assert.rejects(registry.write.slash([alice!.account.address, id], { account: carol!.account }), /NotSlashable/);
    assert.equal((await escrow.read.deals([early]))[13], 2);
    await assert.rejects(registry.write.slash([bob!.account.address, early], { account: carol!.account }), /NotSlashable/);

    // Below MIN_STAKE (100) the listing disappears; topping up brings it back.
    for (let i = 0; i < 2; i++) {
      await escrow.write.createDeal([bob!.account.address, token.address, `0x${'33'.repeat(32)}` as Hex, 4n, 4n, 10n, 10n, 0n, 2], { account: dave!.account });
      const d = await escrow.read.dealCount();
      await escrow.write.acceptDeal([d], { account: bob!.account });
      await networkHelpers.mine(25);
      await escrow.write.settle([d, 10n], { account: dave!.account });
      await registry.write.slash([bob!.account.address, d], { account: carol!.account });
    }
    assert.equal((await registry.read.providerOf([bob!.account.address])).stake, 77n); // 120 → 96 → 77
    assert.equal(await registry.read.listedCount(), 0n);
    await registry.write.addStake([30n], { account: bob!.account });
    assert.equal(await registry.read.listedCount(), 1n);
  });

  it('keeps an exiting provider slashable until it withdraws', async () => {
    const { token, registry, escrow } = await deploy();
    await token.write.mint([dave!.account.address, 10_000n]);
    await token.write.approve([escrow.address, 10_000n], { account: dave!.account });
    await registry.write.register([peer(1), 1n, 2000, DE, 100n], { account: alice!.account });
    await escrow.write.createDeal([alice!.account.address, token.address, `0x${'44'.repeat(32)}` as Hex, 4n, 4n, 10n, 10n, 0n, 2], { account: dave!.account });
    const id = await escrow.read.dealCount();
    await escrow.write.acceptDeal([id], { account: alice!.account });
    await registry.write.requestExit({ account: alice!.account });
    await networkHelpers.mine(25);
    await escrow.write.settle([id, 10n], { account: dave!.account });
    await registry.write.slash([alice!.account.address, id], { account: carol!.account });
    assert.equal((await registry.read.providerOf([alice!.account.address])).stake, 80n);
    assert.equal(await registry.read.listedCount(), 0n, 'an exiting provider is not relisted');
  });
});
