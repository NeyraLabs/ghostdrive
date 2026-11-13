/**
 * End to end: a real Ghostdrive node runs ProviderService against StorageEscrow on the Hardhat EVM.
 * It proves every epoch on its own, and when blocks are deleted or corrupted on its disk it repairs them from a
 * peer before proving. Uses the built packages (packages/{protocol,swarm,node}/dist).
 */
import assert from 'node:assert/strict';
import { describe, it, after } from 'node:test';
import { randomBytes } from 'node:crypto';
import type { StoredSet } from '../../node/dist/index.js';
import { network } from 'hardhat';
import { custom, zeroAddress, type Hex } from 'viem';
import { MemoryBlockstore, StorageTree, blocksOf, planErasure, quotePin, readFile, replicaDealKey, replicaSetKey, shardBlocks, bucketSegments, isDenomination } from '../../protocol/dist/index.js';
import { DealIntake, DealWalletPool, GhostNode, ProviderService, ShardKeeper, fromJson, readListings, sendDealOffer, toJson, type KeeperEvent, type ProviderEvent, type ShardSet } from '../../node/dist/index.js';

const { viem, networkHelpers, provider: ethereum } = await network.create();
const publicClient = await viem.getPublicClient();
const [owner, providerWallet, ...moreWallets] = await viem.getWalletClients();

const nodes: GhostNode[] = [];
after(async () => { await Promise.all(nodes.map((n) => n.stop())); });

async function node(store: MemoryBlockstore): Promise<GhostNode> {
  const n = await GhostNode.create({
    listen: ['/ip4/127.0.0.1/tcp/0'], identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)), blocks: store,
  });
  nodes.push(n);
  return n;
}

describe('provider automation', () => {
  it('proves every epoch by itself and repairs deleted and corrupted blocks from a peer', async () => {
    // A provider node and a backup peer that also holds the file.
    const providerDisk = new MemoryBlockstore();
    const provider = await node(providerDisk);
    const backup = await node(new MemoryBlockstore());
    await backup.dial(provider.addresses[0] as string);
    const put = await provider.drive.putFile(new Uint8Array(randomBytes(600_000)), { name: 'archive.tar' });
    await readFile(backup.network, put.cap); // backup fetches and seeds every block

    const cids = await blocksOf(provider.local, put.cap);
    const tree = await StorageTree.build(await Promise.all(cids.map(async (c) => (await provider.local.get(c)) as Uint8Array)));
    const c = tree.commitment();

    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const token = await viem.deployContract('MockToken');
    await token.write.mint([owner!.account.address, 1000n]);
    await token.write.mint([providerWallet!.account.address, 100n]);
    await token.write.approve([escrow.address, 1000n], { account: owner!.account });
    await token.write.approve([escrow.address, 100n], { account: providerWallet!.account });
    await escrow.write.createDeal([providerWallet!.account.address, token.address, `0x${c.root}` as Hex, BigInt(c.segmentCount), 3n, 10n, 10n, 50n, 32], { account: owner!.account });
    const dealId = await escrow.read.dealCount();
    await escrow.write.acceptDeal([dealId], { account: providerWallet!.account });
    const balanceAfterStake = await token.read.balanceOf([providerWallet!.account.address]);

    const events: ProviderEvent[] = [];
    const service = new ProviderService({
      publicClient: publicClient as never, walletClient: providerWallet as never, escrow: escrow.address,
      local: provider.local, network: provider.network, deals: [{ dealId, cap: put.capString }],
      onEvent: (e) => { events.push(e); },
    });
    const enterEpoch = async (e: bigint) => {
      const start = await escrow.read.epochStart([dealId, e]);
      const now = await publicClient.getBlockNumber();
      if (now <= start) await networkHelpers.mine(Number(start - now) + 1);
    };

    // Epoch 0: nothing wrong, the service proves.
    await enterEpoch(0n);
    await service.tick();
    assert.equal(await escrow.read.proven([dealId, 0n]), true);

    // Damage the provider's disk: one chunk deleted, another replaced with garbage.
    const victimDeleted = cids[2] as string;
    const victimCorrupt = cids[3] as string;
    await providerDisk.delete(victimDeleted);
    await providerDisk.put(victimCorrupt, new Uint8Array(randomBytes(1000)));

    // Epoch 1: the service repairs both from the backup peer, then proves.
    await enterEpoch(1n);
    await service.tick();
    assert.equal(await escrow.read.proven([dealId, 1n]), true);
    const repaired = events.filter((e) => e.kind === 'repaired').map((e) => e.detail).sort();
    assert.deepEqual(repaired, [victimDeleted, victimCorrupt].sort());
    assert.ok(await provider.local.has(victimDeleted));

    // Epoch 2, then close: 3 epochs paid, stake returned.
    await enterEpoch(2n);
    await service.tick();
    assert.equal(await escrow.read.proven([dealId, 2n]), true);
    await networkHelpers.mine(15);
    await escrow.write.closeDeal([dealId], { account: owner!.account });
    // Epoch pay was withdrawn by the service after each proof; the returned stake is a pull payment too.
    assert.equal(await service.withdraw(token.address), 50n);
    const earned = (await token.read.balanceOf([providerWallet!.account.address])) - balanceAfterStake;
    assert.equal(earned, 3n * 10n + 50n);
    assert.equal(service.stats.proofsSubmitted, 3);
    assert.equal(service.stats.blocksRepaired, 2);
    assert.equal(service.stats.errors, 0);
  });

  it('erasure-coded deal: providers prove their shards; a lost parity shard is rebuilt from the others', async () => {
    // The owner encodes a file RS(2,1) and hands one shard to each of three providers, then goes offline.
    const owner_ = await node(new MemoryBlockstore());
    const disks = [new MemoryBlockstore(), new MemoryBlockstore(), new MemoryBlockstore()];
    const providers = await Promise.all(disks.map((d) => node(d)));
    for (const p of providers) await p.dial(owner_.addresses[0] as string);
    await providers[0]!.dial(providers[1]!.addresses[0] as string);
    await providers[0]!.dial(providers[2]!.addresses[0] as string);
    await providers[1]!.dial(providers[2]!.addresses[0] as string);

    const put = await owner_.drive.putFile(new Uint8Array(randomBytes(700_000)), { name: 'records.db', policy: 'random' });
    const cids = await blocksOf(owner_.local, put.cap);
    const blocks = await Promise.all(cids.map(async (c) => (await owner_.local.get(c)) as Uint8Array));
    const plan = await planErasure(blocks, 2, 1);
    for (const [cid, bytes] of plan.parityBlocks) await owner_.network.put(cid, bytes);

    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const token = await viem.deployContract('MockToken');
    await token.write.mint([owner!.account.address, 10_000n]);
    await token.write.approve([escrow.address, 10_000n], { account: owner!.account });
    const wallets = moreWallets.slice(0, 3);
    const deals: bigint[] = [];
    for (let i = 0; i < 3; i++) {
      const byCid = new Map<string, Uint8Array>(cids.map((c, j) => [c, blocks[j]!]));
      for (const [c, b] of plan.parityBlocks) byCid.set(c, b);
      const c = (await StorageTree.build(shardBlocks(plan.layout, i).map((cid) => byCid.get(cid)!))).commitment();
      await escrow.write.createDeal([wallets[i]!.account.address, token.address, `0x${c.root}` as Hex, BigInt(c.segmentCount), 2n, 30n, 10n, 0n, 16], { account: owner!.account });
      const id = await escrow.read.dealCount();
      await escrow.write.acceptDeal([id], { account: wallets[i]!.account });
      deals.push(id);
    }

    const events: ProviderEvent[] = [];
    const services = providers.map((p, i) => new ProviderService({
      publicClient: publicClient as never, walletClient: wallets[i] as never, escrow: escrow.address,
      local: p.local, network: p.network, deals: [{ dealId: deals[i]!, shard: { layout: plan.layout, index: i } }],
      onEvent: (e) => { events.push(e); },
    }));
    const enterEpoch = async (e: bigint) => {
      const start = await escrow.read.epochStart([deals[2]!, e]);
      const now = await publicClient.getBlockNumber();
      if (now <= start) await networkHelpers.mine(Number(start - now) + 1);
    };

    // Epoch 0: each provider fetches its shards from the owner and proves.
    await enterEpoch(0n);
    for (const s of services) await s.tick();
    for (const id of deals) assert.equal(await escrow.read.proven([id, 0n]), true, `deal ${id} epoch 0`);

    // The owner leaves, and the parity provider loses a parity shard that no other node holds.
    await owner_.stop();
    const lostParity = shardBlocks(plan.layout, 2)[0]!;
    await disks[2]!.delete(lostParity);

    await enterEpoch(1n);
    await services[2]!.tick();
    assert.equal(await escrow.read.proven([deals[2]!, 1n]), true);
    assert.ok(events.some((e) => e.kind === 'repaired' && e.detail === lostParity), 'parity shard rebuilt');
    assert.ok(await disks[2]!.has(lostParity));
    assert.equal(services[2]!.stats.errors, 0);
  });

  it('deal offers: providers verify an offer against the chain and the data, then accept and prove on their own', async () => {
    const ownerNode = await node(new MemoryBlockstore());
    const providers = await Promise.all([0, 1, 2].map(() => node(new MemoryBlockstore())));
    for (const p of providers) await p.dial(ownerNode.addresses[0] as string);
    const put = await ownerNode.drive.putFile(new Uint8Array(randomBytes(500_000)), { name: 'ledger.db', policy: 'random' });
    const cids = await blocksOf(ownerNode.local, put.cap);
    const blocks = await Promise.all(cids.map(async (c) => (await ownerNode.local.get(c)) as Uint8Array));
    const plan = await planErasure(blocks, 2, 1);
    for (const [cid, bytes] of plan.parityBlocks) await ownerNode.network.put(cid, bytes);
    const byCid = new Map<string, Uint8Array>(cids.map((c, j) => [c, blocks[j]!]));
    for (const [c, b] of plan.parityBlocks) byCid.set(c, b);

    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const token = await viem.deployContract('MockToken');
    await token.write.mint([owner!.account.address, 10_000n]);
    await token.write.approve([escrow.address, 10_000n], { account: owner!.account });
    const wallets = moreWallets.slice(3, 6);
    for (const w of wallets) await token.write.mint([w!.account.address, 100n]);

    // Each provider runs a service with no deals and an intake that will add them.
    const services = providers.map((p, i) => new ProviderService({
      publicClient: publicClient as never, walletClient: wallets[i] as never, escrow: escrow.address,
      local: p.local, network: p.network, deals: [],
    }));
    const intakes = providers.map((p, i) => new DealIntake({
      node: p.libp2p, service: services[i]!, publicClient: publicClient as never, walletClient: wallets[i] as never,
      escrow: escrow.address, minPricePerGiBEpoch: 5n, maxStake: 20n, acceptedTokens: [token.address],
    }));
    for (const intake of intakes) await intake.start();

    const open = async (i: number, price = 10n, stake = 10n) => {
      const c = (await StorageTree.build(shardBlocks(plan.layout, i).map((cid) => byCid.get(cid)!))).commitment();
      await escrow.write.createDeal([wallets[i]!.account.address, token.address, `0x${c.root}` as Hex, BigInt(c.segmentCount), 2n, 30n, price, stake, 8], { account: owner!.account });
      return escrow.read.dealCount();
    };
    const offer = (dealId: bigint, index: number) => ({ v: 1 as const, escrow: escrow.address, dealId: String(dealId), shard: { layout: plan.layout, index } });

    // Refusals: wrong shard for the root, a deal for another provider, a price under the provider's minimum, a stake too high.
    const d0 = await open(0);
    assert.match((await sendDealOffer(ownerNode.libp2p, providers[0]!.addresses[0]!, offer(d0, 1))).reason ?? '', /do not match/);
    // The refused offer leaves nothing behind: shard 1 was downloaded to check it, then deleted.
    for (const cid of shardBlocks(plan.layout, 1)) assert.equal(await providers[0]!.local.has(cid), false, 'refused shard kept');
    assert.match((await sendDealOffer(ownerNode.libp2p, providers[1]!.addresses[0]!, offer(d0, 0))).reason ?? '', /another provider/);
    const cheap = await open(1, 1n);
    assert.match((await sendDealOffer(ownerNode.libp2p, providers[1]!.addresses[0]!, offer(cheap, 1))).reason ?? '', /below/);
    // Too cheap is known from the chain alone: nothing was downloaded.
    for (const cid of shardBlocks(plan.layout, 1)) assert.equal(await providers[1]!.local.has(cid), false, 'cheap offer fetched data');
    const greedy = await open(2, 10n, 50n);
    assert.match((await sendDealOffer(ownerNode.libp2p, providers[2]!.addresses[0]!, offer(greedy, 2))).reason ?? '', /stake/);

    // Fair offers are accepted on-chain and served without any manual step.
    const d1 = await open(1);
    const d2 = await open(2);
    for (const [i, id] of [[0, d0], [1, d1], [2, d2]] as const) {
      const reply = await sendDealOffer(ownerNode.libp2p, providers[i]!.addresses[0]!, offer(id, i));
      assert.equal(reply.accepted, true, reply.reason);
      assert.equal((await escrow.read.deals([id]))[13], 1); // Active
    }
    const start = await escrow.read.epochStart([d2, 0n]);
    const now = await publicClient.getBlockNumber();
    if (now <= start) await networkHelpers.mine(Number(start - now) + 1);
    const events: ProviderEvent[] = [];
    for (const s of services) await s.tick();
    for (const id of [d0, d1, d2]) assert.equal(await escrow.read.proven([id, 0n]), true, `deal ${id}`);
    assert.equal(events.length, 0);
    assert.deepEqual(intakes.map((x) => x.stats.accepted), [1, 1, 1]);
    for (const intake of intakes) await intake.stop();
  });

  it('shard keeper: a provider that vanishes is replaced from the registry; the shard is rebuilt and proven again', async () => {
    const ownerNode = await node(new MemoryBlockstore());
    const providers = await Promise.all([0, 1, 2, 3].map(() => node(new MemoryBlockstore())));
    for (const p of providers) await p.dial(ownerNode.addresses[0] as string);
    for (let i = 0; i < providers.length; i++) for (let j = i + 1; j < providers.length; j++) await providers[i]!.dial(providers[j]!.addresses[0] as string);
    // A listed provider that is the cheapest but does not answer: the keeper must try it and move on without spending.
    const silent = await node(new MemoryBlockstore());

    const put = await ownerNode.drive.putFile(new Uint8Array(randomBytes(400_000)), { name: 'photos.tar', policy: 'random' });
    const cids = await blocksOf(ownerNode.local, put.cap);
    const blocks = await Promise.all(cids.map(async (c) => (await ownerNode.local.get(c)) as Uint8Array));
    const plan = await planErasure(blocks, 2, 1);
    for (const [cid, bytes] of plan.parityBlocks) await ownerNode.network.put(cid, bytes);

    const token = await viem.deployContract('MockToken');
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const registry = await viem.deployContract('ProviderRegistry', [token.address, 1n, 0n, escrow.address, 1000]);
    await token.write.mint([owner!.account.address, 100_000n]);
    const wallets = moreWallets.slice(6, 11);
    for (let i = 0; i < 5; i++) {
      await token.write.mint([wallets[i]!.account.address, 1_000n]);
      await token.write.approve([registry.address, 1n], { account: wallets[i]!.account });
      const endpoint = (i < 4 ? providers[i]! : silent).addresses[0] as string;
      await registry.write.register([endpoint, i < 4 ? 1n : 0n, 10, '0x5a5a', 1n], { account: wallets[i]!.account });
    }
    const services = providers.map((p, i) => new ProviderService({
      publicClient: publicClient as never, walletClient: wallets[i] as never, escrow: escrow.address, local: p.local, network: p.network, deals: [],
    }));
    for (let i = 0; i < 4; i++) {
      await new DealIntake({ node: providers[i]!.libp2p, service: services[i]!, publicClient: publicClient as never, walletClient: wallets[i] as never, escrow: escrow.address, maxStake: 10n, acceptedTokens: [token.address] }).start();
    }

    // Place shards 0..2 with providers 0..2 through offers.
    const terms = { epochs: 6n, epochBlocks: 30n, pricePerGiBEpoch: 10n, stake: 5n, challenges: 8, token: token.address };
    const listings = await readListings(publicClient as never, registry.address);
    const byCid = new Map<string, Uint8Array>(cids.map((c, j) => [c, blocks[j]!]));
    for (const [c, b] of plan.parityBlocks) byCid.set(c, b);
    const set: ShardSet = { layout: plan.layout, deals: [], terms };
    for (let i = 0; i < 3; i++) {
      const c = (await StorageTree.build(shardBlocks(plan.layout, i).map((cid) => byCid.get(cid)!))).commitment();
      await token.write.approve([escrow.address, 60n], { account: owner!.account });
      await escrow.write.createDeal([wallets[i]!.account.address, token.address, `0x${c.root}` as Hex, BigInt(c.segmentCount), 6n, 30n, 10n, 5n, 8], { account: owner!.account });
      const id = await escrow.read.dealCount();
      const reply = await sendDealOffer(ownerNode.libp2p, providers[i]!.addresses[0]!, { v: 1, escrow: escrow.address, dealId: String(id), shard: { layout: plan.layout, index: i } });
      assert.equal(reply.accepted, true, reply.reason);
      set.deals.push({ dealId: id, index: i, provider: listings.find((l) => l.address.toLowerCase() === wallets[i]!.account.address.toLowerCase())! });
    }
    const keeperEvents: KeeperEvent[] = [];
    const keeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: escrow.address, registry: registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, onEvent: (e) => { keeperEvents.push(e); },
    });

    const into = async (dealId: bigint, e: bigint) => {
      const start = await escrow.read.epochStart([dealId, e]);
      const now = await publicClient.getBlockNumber();
      if (now <= start) await networkHelpers.mine(Number(start - now) + 1);
    };
    await into(set.deals[2]!.dealId, 0n);
    for (const s of services.slice(0, 3)) await s.tick();

    // Provider 1 disappears for good, and the owner no longer has its own copy of shard 1.
    const lostDeal = set.deals[1]!.dealId;
    await providers[1]!.stop();
    for (const cid of shardBlocks(plan.layout, 1)) await ownerNode.local.delete(cid);
    for (const e of [1n, 2n]) { await into(set.deals[2]!.dealId, e); await services[0]!.tick(); await services[2]!.tick(); }
    await into(set.deals[2]!.dealId, 3n);

    await keeper.tick();
    assert.equal((await escrow.read.deals([lostDeal]))[13], 2, 'old deal Failed');
    const kinds = keeperEvents.map((e) => e.kind);
    assert.ok(kinds.includes('settled') && kinds.includes('failed') && kinds.includes('rebuilt') && kinds.includes('replaced'), kinds.join(','));
    // The vanished provider's registry bond (1 token) was slashed for the failed deal.
    assert.ok(kinds.includes('slashed'), kinds.join(','));
    assert.equal(await registry.read.slashedDeal([lostDeal]), true);
    assert.equal((await registry.read.providerOf([wallets[1]!.account.address])).stake, 0n);
    const replacement = set.deals[1]!;
    assert.equal(replacement.provider!.address.toLowerCase(), wallets[3]!.account.address.toLowerCase());
    assert.notEqual(replacement.dealId, lostDeal);
    assert.equal((await escrow.read.deals([replacement.dealId]))[13], 1, 'new deal Active');

    // The new provider proves shard 1 on its own.
    await into(replacement.dealId, 0n);
    await services[3]!.tick();
    assert.equal(await escrow.read.proven([replacement.dealId, 0n]), true);
    assert.equal(keeper.stats.replaced, 1);
    assert.equal(keeper.stats.refused, 1);
    // The cheapest listing never proved its endpoint, so it was skipped before any approve or createDeal.
    const refused = keeperEvents.find((e) => e.kind === 'refused')!;
    assert.equal(refused.dealId, undefined);
    assert.match(refused.detail, /did not prove its wallet/);
    for (let id = 1n; id <= await escrow.read.dealCount(); id++) {
      assert.notEqual((await escrow.read.deals([id]))[1].toLowerCase(), wallets[4]!.account.address.toLowerCase(), 'no deal opened for the silent listing');
    }
  });

  it('store: the keeper places every shard of a new file with independent providers on its own, and the state survives a restart', async () => {
    const ownerNode = await node(new MemoryBlockstore());
    const providers = await Promise.all([0, 1, 2].map(() => node(new MemoryBlockstore())));
    for (const p of providers) await p.dial(ownerNode.addresses[0] as string);
    // Listed but too expensive for this owner: never offered a shard.
    const pricey = await node(new MemoryBlockstore());

    const put = await ownerNode.drive.putFile(new Uint8Array(randomBytes(300_000)), { name: 'notes.tar', policy: 'random' });
    const cids = await blocksOf(ownerNode.local, put.cap);
    const plan = await planErasure(await Promise.all(cids.map(async (c) => (await ownerNode.local.get(c)) as Uint8Array)), 2, 1);
    for (const [cid, bytes] of plan.parityBlocks) await ownerNode.network.put(cid, bytes);

    const token = await viem.deployContract('MockToken');
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const registry = await viem.deployContract('ProviderRegistry', [token.address, 1n, 0n, escrow.address, 1000]);
    await token.write.mint([owner!.account.address, 100_000n]);
    const wallets = moreWallets.slice(11, 15);
    for (let i = 0; i < 4; i++) {
      await token.write.mint([wallets[i]!.account.address, 1_000n]);
      await token.write.approve([registry.address, 1n], { account: wallets[i]!.account });
      const endpoint = (i < 3 ? providers[i]! : pricey).addresses[0] as string;
      await registry.write.register([endpoint, i < 3 ? 2n : 50n, 10, '0x5a5a', 1n], { account: wallets[i]!.account });
    }
    const services = providers.map((p, i) => new ProviderService({
      publicClient: publicClient as never, walletClient: wallets[i] as never, escrow: escrow.address, local: p.local, network: p.network, deals: [],
    }));
    for (let i = 0; i < 3; i++) {
      await new DealIntake({ node: providers[i]!.libp2p, service: services[i]!, publicClient: publicClient as never, walletClient: wallets[i] as never, escrow: escrow.address, minPricePerGiBEpoch: 2n, maxStake: 10n, acceptedTokens: [token.address] }).start();
    }

    // What `ghostdrive store` writes: the layout and terms, no deals yet.
    const set: StoredSet = {
      id: 'test', name: 'notes.tar', createdAt: new Date().toISOString(), layout: plan.layout,
      terms: { epochs: 4n, epochBlocks: 30n, pricePerGiBEpoch: 5n, stake: 3n, challenges: 8, token: token.address },
      deals: plan.placement.map((_, index) => ({ index, dealId: null, provider: null })),
    };
    let saved = '';
    const events: KeeperEvent[] = [];
    const keeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: escrow.address, registry: registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true,
      onChange: () => { saved = JSON.stringify(toJson({ rpcUrl: '', escrow: escrow.address, registry: registry.address, token: token.address, sets: [set] })); },
      onEvent: (e) => { events.push(e); },
    });
    await keeper.tick();
    assert.equal(keeper.stats.placed, 3, events.map((e) => `${e.kind}:${e.detail}`).join(','));
    const holders = set.deals.map((d) => d.provider!.address.toLowerCase());
    assert.equal(new Set(holders).size, 3, 'three independent providers');
    assert.ok(!holders.includes(wallets[3]!.account.address.toLowerCase()), 'the provider above the owner\'s price is not offered');
    for (const d of set.deals) {
      const deal = await escrow.read.deals([d.dealId!]);
      assert.equal(deal[13], 1, 'Active');
      assert.equal(deal[8], 5n, 'price per epoch = 5 per GiB × 1 GiB');
    }

    // A restart reads the same deals back; a pass over placed, healthy deals opens nothing new.
    const restored = fromJson(JSON.parse(saved)).sets[0]!;
    assert.deepEqual(restored.deals.map((d) => d.dealId), set.deals.map((d) => d.dealId));
    const again = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: escrow.address, registry: registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [restored], allowSameSubnet: true,
    });
    const before = await escrow.read.dealCount();
    await again.tick();
    assert.equal(await escrow.read.dealCount(), before);

    // Every provider proves its shard in the first epoch.
    const start = await escrow.read.epochStart([set.deals[2]!.dealId!, 0n]);
    const now = await publicClient.getBlockNumber();
    if (now <= start) await networkHelpers.mine(Number(start - now) + 1);
    for (const s of services) await s.tick();
    for (const d of set.deals) assert.equal(await escrow.read.proven([d.dealId!, 0n]), true);
  });
  it('a 6-decimal tUSDC pin: deals escrow what the quote said; a pin priced for 18 decimals is refused before any transaction', async () => {
    const ownerNode = await node(new MemoryBlockstore());
    const providers = await Promise.all([0, 1, 2].map(() => node(new MemoryBlockstore())));
    for (const p of providers) await p.dial(ownerNode.addresses[0] as string);
    const put = await ownerNode.drive.putFile(new Uint8Array(randomBytes(200_000)), { name: 'hot.bin', policy: 'random' });
    const cids = await blocksOf(ownerNode.local, put.cap);
    const blocks = await Promise.all(cids.map(async (c) => (await ownerNode.local.get(c)) as Uint8Array));
    const plan = await planErasure(blocks, 1, 2);
    for (const [cid, bytes] of plan.parityBlocks) await ownerNode.network.put(cid, bytes);

    const usdc = await viem.deployContract('TestUSDC');
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const registry = await viem.deployContract('ProviderRegistry', [usdc.address, 1n, 0n, escrow.address, 1000]);
    await usdc.write.faucet([owner!.account.address, 10_000_000n]); // 10 tUSDC
    const wallets = moreWallets.slice(0, 3);
    for (let i = 0; i < 3; i++) {
      await usdc.write.faucet([wallets[i]!.account.address, 1_000n]);
      await usdc.write.approve([registry.address, 1n], { account: wallets[i]!.account });
      await registry.write.register([providers[i]!.addresses[0] as string, 1n, 10, '0x5a5a', 1n], { account: wallets[i]!.account });
    }
    const services = providers.map((p, i) => new ProviderService({
      publicClient: publicClient as never, walletClient: wallets[i] as never, escrow: escrow.address, local: p.local, network: p.network, deals: [],
    }));
    for (let i = 0; i < 3; i++) {
      await new DealIntake({ node: providers[i]!.libp2p, service: services[i]!, publicClient: publicClient as never, walletClient: wallets[i] as never, escrow: escrow.address, maxStake: 10n, acceptedTokens: [usdc.address] }).start();
    }
    const bytes = blocks.reduce((n, b) => n + b.length, 0);
    const base = { tier: 'hot' as const, bytes, blocks: blocks.length, months: 1, tokenUsd: 1 };
    const in18 = quotePin({ ...base }); // what early nodes wrote
    const in6 = quotePin({ ...base, decimals: 6 });
    // as on 9 November: the pin was priced as if the token had 18 decimals
    const set: ShardSet = {
      layout: plan.layout, deals: plan.placement.map((_, index) => ({ index, dealId: null, provider: null })),
      terms: { epochs: 4n, epochBlocks: 30n, pricePerGiBEpoch: in18.pricePerGiBEpoch, stake: 0n, challenges: 8, token: usdc.address },
    };
    const events: KeeperEvent[] = [];
    const keeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: escrow.address, registry: registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, onEvent: (e) => { events.push(e); },
    });
    await keeper.tick();
    assert.equal(await escrow.read.dealCount(), 0n, 'no deal, no approve: nothing reached the chain');
    assert.equal(await usdc.read.allowance([owner!.account.address, escrow.address]), 0n);
    assert.ok(events.some((e) => e.kind === 'error' && /priced for a 18-decimal token but tUSDC has 6/.test(e.detail)), events.map((e) => e.detail).join(' | '));

    // Repriced in the token's own units (what `ghostdrive pin` does again): the deals escrow exactly the quote.
    Object.assign(set, { terms: { ...set.terms, pricePerGiBEpoch: in6.pricePerGiBEpoch, decimals: 6 } });
    await keeper.tick();
    assert.equal(keeper.stats.placed, 3, events.map((e) => `${e.kind}:${e.detail}`).join(','));
    for (const d of set.deals) {
      const deal = await escrow.read.deals([d.dealId!]);
      assert.equal(deal[8], in6.pricePerGiBEpoch, 'price per epoch = the quote per GiB × 1 GiB');
    }
    assert.equal(10_000_000n - (await usdc.read.balanceOf([owner!.account.address])), in6.pricePerGiBEpoch * 4n * 3n);
    assert.ok(in6.pricePerGiBEpoch < 1_000_000n, 'well under one tUSDC per GiB-epoch');
  });
  it('operator cohorts: three copies with one operator are flagged, and one moves when another operator joins', async () => {
    const ownerNode = await node(new MemoryBlockstore());
    const providers = await Promise.all([0, 1, 2, 3].map(() => node(new MemoryBlockstore())));
    for (const p of providers) await p.dial(ownerNode.addresses[0] as string);
    const put = await ownerNode.drive.putFile(new Uint8Array(randomBytes(200_000)), { name: 'hot.bin', policy: 'random' });
    const cids = await blocksOf(ownerNode.local, put.cap);
    // the hot layout: one data shard and two parity shards, three full copies
    const plan = await planErasure(await Promise.all(cids.map(async (c) => (await ownerNode.local.get(c)) as Uint8Array)), 1, 2);
    for (const [cid, bytes] of plan.parityBlocks) await ownerNode.network.put(cid, bytes);

    const token = await viem.deployContract('MockToken');
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const registry = await viem.deployContract('ProviderRegistry', [token.address, 1n, 0n, escrow.address, 1000]);
    await token.write.mint([owner!.account.address, 100_000n]);
    const wallets = moreWallets.slice(14, 18);
    const services = providers.map((p, i) => new ProviderService({
      publicClient: publicClient as never, walletClient: wallets[i] as never, escrow: escrow.address, local: p.local, network: p.network, deals: [],
    }));
    const register = async (i: number) => {
      await token.write.mint([wallets[i]!.account.address, 1_000n]);
      await token.write.approve([registry.address, 1n], { account: wallets[i]!.account });
      await registry.write.register([providers[i]!.addresses[0] as string, 2n, 10, '0x5a5a', 1n], { account: wallets[i]!.account });
      // the first three share one operator; the fourth is run by someone else, and each says so
      await new DealIntake({
        node: providers[i]!.libp2p, service: services[i]!, publicClient: publicClient as never, walletClient: wallets[i] as never, escrow: escrow.address,
        minPricePerGiBEpoch: 2n, maxStake: 10n, acceptedTokens: [token.address], operator: i < 3 ? 'operator-one' : 'alice',
      }).start();
    };
    for (let i = 0; i < 3; i++) await register(i);

    const set: StoredSet = {
      id: 'hot', name: 'hot.bin', createdAt: new Date().toISOString(), layout: plan.layout,
      terms: { epochs: 6n, epochBlocks: 30n, pricePerGiBEpoch: 5n, stake: 3n, challenges: 8, token: token.address },
      deals: plan.placement.map((_, index) => ({ index, dealId: null, provider: null })),
    };
    const events: KeeperEvent[] = [];
    const keeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: escrow.address, registry: registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, rebalance: true, rebalanceEveryMs: 0,
      onEvent: (e) => { events.push(e); },
    });
    await keeper.tick();
    const log = () => events.map((e) => `${e.kind}:${e.detail}`).join(' | ');
    assert.equal(keeper.stats.placed, 3, log());
    assert.ok(set.deals.every((d) => d.provider!.operator === 'operator-one'), 'each provider told the owner its operator');
    assert.ok(events.some((e) => e.kind === 'cohort-risk' && /^Single-operator risk: 3 of 3/.test(e.detail)), log());
    // nowhere to move yet: no transaction, no rebuild
    const dealsBefore = await escrow.read.dealCount();
    await keeper.tick();
    assert.equal(await escrow.read.dealCount(), dealsBefore);
    assert.equal(keeper.stats.moved, 0);

    // another operator joins: exactly one copy moves there, for the old deal's remaining epochs
    await register(3);
    await keeper.tick();
    assert.equal(keeper.stats.moved, 1, log());
    const moved = set.deals.find((d) => d.provider!.operator === 'alice');
    assert.ok(moved, log());
    assert.equal(set.deals.filter((d) => d.provider!.operator === 'operator-one').length, 2);
    const fresh = await escrow.read.deals([moved.dealId!]);
    assert.equal(fresh[13], 1, 'the new deal is Active');
    assert.equal(fresh[5], 6n, 'it covers the epochs the old deal had left');
    // the old deal is not cancelled (escrow has no early exit): it runs to its end
    const old = BigInt(String(events.find((e) => e.kind === 'moved')!.detail.match(/deal (\d+) runs/)![1]));
    assert.equal((await escrow.read.deals([old]))[13], 1);
    assert.ok(events.some((e) => e.kind === 'cohort-risk' && /^Spread over 2 operators/.test(e.detail)), log());
    // compliant now: further passes move nothing
    await keeper.tick();
    assert.equal(keeper.stats.moved, 1);
  });
  it('unique replicas: a hot pin\'s three deals store three different copies, and a lost one is rebuilt from another\'s', async () => {
    const ownerNode = await node(new MemoryBlockstore());
    const providers = await Promise.all([0, 1, 2, 3].map(() => node(new MemoryBlockstore())));
    for (const p of providers) await p.dial(ownerNode.addresses[0] as string);
    const data = new Uint8Array(randomBytes(150_000));
    const put = await ownerNode.drive.putFile(data, { name: 'unique.bin', policy: 'random' });
    const cids = await blocksOf(ownerNode.local, put.cap);
    const plan = await planErasure(await Promise.all(cids.map(async (c) => (await ownerNode.local.get(c)) as Uint8Array)), 1, 2);
    for (const [cid, bytes] of plan.parityBlocks) await ownerNode.network.put(cid, bytes);

    const token = await viem.deployContract('MockToken');
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const registry = await viem.deployContract('ProviderRegistry', [token.address, 1n, 0n, escrow.address, 1000]);
    await token.write.mint([owner!.account.address, 100_000n]);
    const wallets = moreWallets.slice(14, 18); // a fresh escrow and registry: the cohort test's wallets are free here
    const services = providers.map((p, i) => new ProviderService({
      publicClient: publicClient as never, walletClient: wallets[i] as never, escrow: escrow.address, local: p.local, network: p.network, deals: [],
    }));
    for (let i = 0; i < 4; i++) {
      await token.write.mint([wallets[i]!.account.address, 1_000n]);
      await token.write.approve([registry.address, 1n], { account: wallets[i]!.account });
      await registry.write.register([providers[i]!.addresses[0] as string, 2n, 10, '0x5a5a', 1n], { account: wallets[i]!.account });
      await new DealIntake({
        node: providers[i]!.libp2p, service: services[i]!, publicClient: publicClient as never, walletClient: wallets[i] as never, escrow: escrow.address,
        minPricePerGiBEpoch: 2n, maxStake: 10n, acceptedTokens: [token.address], operator: `op-${i}`,
      }).start();
    }
    const setKey = replicaSetKey(new Uint8Array(randomBytes(32)), 'unique');
    const set: StoredSet = {
      id: 'unique', name: 'unique.bin', createdAt: new Date().toISOString(), layout: plan.layout, uniqueReplicas: 1,
      allowProviders: wallets.map((w) => w!.account.address.toLowerCase()),
      terms: { epochs: 6n, epochBlocks: 30n, pricePerGiBEpoch: 5n, stake: 3n, challenges: 8, token: token.address },
      deals: plan.placement.map((_, index) => ({ index, dealId: null, provider: null })),
    };
    const events: KeeperEvent[] = [];
    const keeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: escrow.address, registry: registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, replicaKey: () => setKey,
      onEvent: (e) => { events.push(e); },
    });
    await keeper.tick();
    const log = () => events.map((e) => `${e.kind}:${e.detail}`).join(' | ');
    assert.equal(keeper.stats.placed, 3, log());
    // three deals, three roots, no CID in common, and none of them the file's own blocks
    const roots = await Promise.all(set.deals.map(async (d) => (await escrow.read.deals([d.dealId!]))[3]));
    assert.equal(new Set(roots).size, 3);
    const stored = set.deals.map((d) => d.replica!.cids);
    assert.equal(new Set(stored.flat()).size, stored.flat().length);
    for (const c of stored.flat()) assert.ok(!cids.includes(c) && !plan.parityBlocks.has(c));
    // the owner's node keeps the plain file, not every deal's copy
    for (const c of stored.flat()) assert.equal(await ownerNode.local.has(c), false);
    // every provider proves its own copy
    const start = await escrow.read.epochStart([set.deals[2]!.dealId!, 0n]);
    const now = await publicClient.getBlockNumber();
    if (now <= start) await networkHelpers.mine(Number(start - now) + 1);
    for (const s of services) await s.tick();
    for (const d of set.deals) assert.equal(await escrow.read.proven([d.dealId!, 0n]), true, log());

    // the owner's node loses the plain file; shard 0 is moved: it is rebuilt from another deal's whitened copy only
    for (const c of [...cids, ...plan.parityBlocks.keys()]) await ownerNode.local.delete(c);
    const before = set.deals[0]!.replica!.cids;
    assert.ok(keeper.retire(set, 0));
    await keeper.tick();
    assert.equal(keeper.stats.replaced, 1, log());
    assert.ok(events.some((e) => e.kind === 'rebuilt' && e.index === 0), log());
    assert.notDeepEqual(set.deals[0]!.replica!.cids, before);
    // and the file still reads back through the copies
    for (const d of set.deals) ownerNode.replicas.add({ plain: shardBlocks(plan.layout, d.index), record: d.replica!, dealKey: replicaDealKey(setKey, d.index, d.replica!.nonce) });
    ownerNode.reader.addLayout(plan.layout);
    const back = await readFile(ownerNode.reader, put.cap);
    assert.equal(Buffer.compare(Buffer.from(back.bytes), Buffer.from(data)), 0);
  });
  it('unlinkable pin: every deal opens from its own fresh wallet, never the main one; sizes are bucketed; providers prove and get paid', async () => {
    const ownerNode = await node(new MemoryBlockstore());
    const providers = await Promise.all([0, 1, 2].map(() => node(new MemoryBlockstore())));
    for (const p of providers) await p.dial(ownerNode.addresses[0] as string);
    const put = await ownerNode.drive.putFile(new Uint8Array(randomBytes(150_000)), { name: 'private.bin', policy: 'random' });
    const cids = await blocksOf(ownerNode.local, put.cap);
    const blocks = await Promise.all(cids.map(async (c) => (await ownerNode.local.get(c)) as Uint8Array));
    const plan = await planErasure(blocks, 1, 2); // hot: three full copies
    for (const [cid, bytes] of plan.parityBlocks) await ownerNode.network.put(cid, bytes);

    const token = await viem.deployContract('MockToken');
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const registry = await viem.deployContract('ProviderRegistry', [token.address, 1n, 0n, escrow.address, 1000]);
    await token.write.mint([owner!.account.address, 10n ** 22n]);
    const wallets = moreWallets.slice(0, 3);
    const services = providers.map((p, i) => new ProviderService({
      publicClient: publicClient as never, walletClient: wallets[i] as never, escrow: escrow.address, local: p.local, network: p.network, deals: [],
    }));
    for (let i = 0; i < 3; i++) {
      await token.write.mint([wallets[i]!.account.address, 1_000n]);
      await token.write.approve([registry.address, 1n], { account: wallets[i]!.account });
      await registry.write.register([providers[i]!.addresses[0] as string, 2n, 10, '0x5a5a', 1n], { account: wallets[i]!.account });
      await new DealIntake({ node: providers[i]!.libp2p, service: services[i]!, publicClient: publicClient as never, walletClient: wallets[i] as never, escrow: escrow.address, minPricePerGiBEpoch: 2n, maxStake: 10n, acceptedTokens: [token.address] }).start();
    }

    // The deal wallet pool: three wallets topped up at once (no delay in a test) from the main wallet.
    const ownerKey = `0x${randomBytes(32).toString('hex')}` as Hex;
    let state = { next: 0, wallets: [] as never[] } as { next: number; wallets: { index: number; address: Hex; funded: string }[] };
    const pool = new DealWalletPool({
      ownerKey, publicClient: publicClient as never, main: owner as never, rpcUrl: '', transport: custom(ethereum) as never,
      token: token.address, escrow: escrow.address, state: state as never, save: async (s) => { state = s as never; },
      poolSize: 3, fundingDelay: { minMs: 0, maxMs: 0 }, firstDealDelay: { minMs: 0, maxMs: 0 }, ethTopUp: 10n ** 17n, // Hardhat's gas is dearer than Base's
    });
    await pool.tick();
    assert.equal(state.wallets.length, 3);
    for (const w of state.wallets) {
      assert.ok(isDenomination(BigInt(w.funded), 18), `top-up ${w.funded} is a fixed denomination`);
      assert.equal(await token.read.balanceOf([w.address]), BigInt(w.funded));
    }

    const set: StoredSet = {
      id: 'private', name: 'private.bin', createdAt: new Date().toISOString(), layout: plan.layout, unlinkable: true, uniqueReplicas: 1,
      terms: { epochs: 4n, epochBlocks: 30n, pricePerGiBEpoch: 5n, stake: 3n, challenges: 8, token: token.address },
      deals: plan.placement.map((_, index) => ({ index, dealId: null, provider: null })),
    };
    const events: KeeperEvent[] = [];
    const keeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: escrow.address, registry: registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, dealWallets: pool,
      replicaKey: () => replicaSetKey(new Uint8Array(32).fill(5), 'private'), // with unique replicas: whitened, then padded
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 }, onEvent: (e) => { events.push(e); },
    });
    await keeper.tick();
    assert.equal(keeper.stats.placed, 3, events.map((e) => `${e.kind}:${e.detail}`).join(','));

    const main = owner!.account.address.toLowerCase();
    const payers = new Set<string>();
    for (const d of set.deals) {
      const deal = await escrow.read.deals([d.dealId!]);
      const payer = deal[0].toLowerCase();
      assert.notEqual(payer, main, 'no deal is opened by the main wallet');
      assert.equal(payer, state.wallets.find((w) => w.index === d.wallet)!.address.toLowerCase(), 'the deal names its own deal wallet');
      payers.add(payer);
      // the segment count is a bucket, not this file's size
      assert.equal(Number(deal[4]), bucketSegments(Number(deal[4])));
      assert.ok(Number(deal[4]) >= 64);
    }
    assert.equal(payers.size, 3, 'three deals, three wallets');
    // three different roots: whitened copies, each padded to the same bucket
    const roots = await Promise.all(set.deals.map(async (d) => (await escrow.read.deals([d.dealId!]))[3]));
    assert.equal(new Set(roots).size, 3);
    // The main wallet never called the escrow: its only transactions were the fixed top-ups.
    const logs = await publicClient.getContractEvents({ address: escrow.address, abi: escrow.abi, eventName: 'DealCreated', fromBlock: 0n });
    assert.ok(logs.every((l) => (l.args as { owner: string }).owner.toLowerCase() !== main));

    // The providers prove the padded shards and are paid for the epoch.
    const before = await Promise.all(wallets.map((w) => token.read.balanceOf([w!.account.address])));
    const start = await escrow.read.epochStart([set.deals[2]!.dealId!, 0n]);
    const now = await publicClient.getBlockNumber();
    if (now <= start) await networkHelpers.mine(Number(start - now) + 1);
    for (const s of services) await s.tick();
    for (const d of set.deals) assert.equal(await escrow.read.proven([d.dealId!, 0n]), true);
    for (const s of services) await s.withdraw(token.address).catch(() => 0n);
    const after = await Promise.all(wallets.map((w) => token.read.balanceOf([w!.account.address])));
    assert.ok(after.some((b, i) => b > before[i]!), 'providers were paid for the proven epoch');
  });
});
