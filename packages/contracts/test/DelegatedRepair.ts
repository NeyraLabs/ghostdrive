/**
 * Delegated repair end to end, on a Hardhat chain with real libp2p nodes: the owner funds a RepairVault budget and
 * hands the signed ticket to its providers, goes away, a provider vanishes, and another provider rebuilds the lost
 * shard from the survivors and places it with a new provider, paid from the budget. The owner, back, adopts it.
 */
import assert from 'node:assert/strict';
import { describe, it, after } from 'node:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { network } from 'hardhat';
import { custom, zeroAddress, type Hex } from 'viem';
import { Identity, MemoryBlockstore, StorageTree, blocksOf, bucketSegments, challengesForShard, planErasure, replicaSetKey, shardBlocks, signRepairTicket } from '../../protocol/dist/index.js';
import {
  DealIntake, DealWalletPool, GhostNode, RepairWatcher, writeTickets, ProviderService, ShardKeeper, acceptTicket, adoptFromChain, deliverTicket, openRepair, readListings, readTickets,
  sendDealOffer, sendRepairTicket, serveRepairTickets, ticketSet, vaultPayer, type KeeperEvent, type ShardSet, type StoredSet,
} from '../../node/dist/index.js';

const { viem, networkHelpers, provider: ethereum } = await network.create();
const publicClient = await viem.getPublicClient();
const [owner, ...wallets0] = await viem.getWalletClients();
const wallets = wallets0.slice(10, 14);
const walletsU = wallets0.slice(14, 18);
const walletsP = wallets0.slice(4, 8);
const walletsQ = wallets0.slice(0, 4);

const nodes: GhostNode[] = [];
after(async () => { await Promise.all(nodes.map((n) => n.stop().catch(() => undefined))); });

async function node(store: MemoryBlockstore): Promise<GhostNode> {
  const n = await GhostNode.create({
    listen: ['/ip4/127.0.0.1/tcp/0'], identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)), blocks: store,
  });
  nodes.push(n);
  return n;
}

const send = async (fn: () => Promise<Hex>): Promise<Hex> => {
  const hash = await fn();
  const r = await publicClient.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`reverted ${hash}`);
  return hash;
};

describe('delegated repair', () => {
  it('a provider repairs a lost shard from the budget while the owner is away; the owner adopts it on return', async () => {
    const ownerNode = await node(new MemoryBlockstore());
    const providers = await Promise.all([0, 1, 2, 3].map(() => node(new MemoryBlockstore())));
    for (const p of providers) await p.dial(ownerNode.addresses[0] as string);
    for (let i = 0; i < providers.length; i++) for (let j = i + 1; j < providers.length; j++) await providers[i]!.dial(providers[j]!.addresses[0] as string);

    const put = await ownerNode.drive.putFile(new Uint8Array(randomBytes(300_000)), { name: 'archive.tar', policy: 'random' });
    const cids = await blocksOf(ownerNode.local, put.cap);
    const blocks = await Promise.all(cids.map(async (c) => (await ownerNode.local.get(c)) as Uint8Array));
    const plan = await planErasure(blocks, 2, 1);
    for (const [cid, bytes] of plan.parityBlocks) await ownerNode.network.put(cid, bytes);

    const token = await viem.deployContract('MockToken');
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const registry = await viem.deployContract('ProviderRegistry', [token.address, 1n, 0n, escrow.address, 1000]);
    const vault = await viem.deployContract('RepairVault', [escrow.address]);
    await token.write.mint([owner!.account.address, 100_000n]);
    for (let i = 0; i < 4; i++) {
      await token.write.mint([wallets[i]!.account.address, 1_000n]);
      await token.write.approve([registry.address, 1n], { account: wallets[i]!.account });
      await registry.write.register([providers[i]!.addresses[0] as string, 1n, 10, '0x5a5a', 1n], { account: wallets[i]!.account });
    }
    const services = providers.map((p, i) => new ProviderService({
      publicClient: publicClient as never, walletClient: wallets[i] as never, escrow: escrow.address, local: p.local, network: p.network, deals: [],
    }));
    for (let i = 0; i < 4; i++) {
      await new DealIntake({ node: providers[i]!.libp2p, service: services[i]!, publicClient: publicClient as never, walletClient: wallets[i] as never, escrow: escrow.address, maxStake: 10n, acceptedTokens: [token.address] }).start();
    }

    // The owner places shards 0..2 with providers 0..2.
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

    // While online the owner funds repairs and hands the signed ticket to its three providers.
    const chainId = await publicClient.getChainId();
    const repair = await openRepair({
      publicClient: publicClient as never, walletClient: owner as never, chainId, vault: vault.address, escrow: escrow.address, registry: registry.address,
      setId: 'archive0000000001', name: 'archive.tar', set, graceMs: 0, send,
    });
    assert.deepEqual([...repair.delegates].sort(), wallets.slice(0, 3).map((w) => w.account.address.toLowerCase()).sort());
    const dirs = await Promise.all(providers.map(() => mkdtemp(join(tmpdir(), 'gd-repair-'))));
    for (let i = 0; i < 4; i++) await serveRepairTickets(providers[i]!.libp2p, dirs[i]!, wallets[i]!.account.address);
    assert.equal(await deliverTicket(repair, ownerNode.identity, (endpoint, t) => sendRepairTicket(ownerNode.libp2p, endpoint, t)), true);
    assert.equal(repair.sentTo!.length, 3);
    assert.equal((await readTickets(dirs[0]!)).length, 1);
    assert.equal((await readTickets(dirs[3]!)).length, 0, 'provider 3 holds none of the file and is no delegate');

    // A ticket that another Ghost ID signed, or one naming someone else, is refused.
    const stranger = await Identity.fromSeed(new Uint8Array(32).fill(3));
    const forged = { ...repair.ticket!, sig: (await signRepairTicket(stranger, repair.body)).sig };
    assert.equal((await acceptTicket(dirs[3]!, forged, wallets[0]!.account.address)).accepted, false);
    assert.equal((await acceptTicket(dirs[3]!, repair.ticket!, wallets[3]!.account.address)).accepted, false);

    // The owner goes away; provider 1 vanishes for good and its deal fails.
    await ownerNode.stop();
    const into = async (dealId: bigint, e: bigint) => {
      const start = await escrow.read.epochStart([dealId, e]);
      const now = await publicClient.getBlockNumber();
      if (now <= start) await networkHelpers.mine(Number(start - now) + 1);
    };
    await into(set.deals[2]!.dealId!, 0n);
    for (const s of [services[0]!, services[2]!]) await s.tick();
    const lostDeal = set.deals[1]!.dealId!;
    await providers[1]!.stop();
    for (const e of [1n, 2n]) { await into(set.deals[2]!.dealId!, e); await services[0]!.tick(); await services[2]!.tick(); }
    await into(set.deals[2]!.dealId!, 3n);

    // Provider 0, a delegate, keeps the pin: it rebuilds shard 1 from shards 0 and 2 and pays from the vault.
    const held = (await readTickets(dirs[0]!))[0]!;
    const events: KeeperEvent[] = [];
    const before = (await vault.read.budgets([repair.budgetId]))[6];
    const delegateKeeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: wallets[0] as never, escrow: escrow.address, registry: registry.address,
      node: providers[0]!.libp2p, network: providers[0]!.network, sets: [ticketSet(held)], allowSameSubnet: true,
      payer: vaultPayer(publicClient as never, wallets[0] as never, held.ticket.body, send),
      adopt: adoptFromChain(publicClient as never, held.ticket.body),
      delegate: { waitMs: () => 0 },
      onEvent: (e) => { events.push(e); },
    });
    await delegateKeeper.tick();
    const kinds = events.map((e) => e.kind);
    assert.ok(kinds.includes('failed') && kinds.includes('rebuilt') && kinds.includes('replaced'), kinds.join(',') + ' ' + events.map((e) => e.detail).join(' | '));
    const repaired = await escrow.read.dealCount();
    const deal = await escrow.read.deals([repaired]);
    assert.equal(deal[0].toLowerCase(), vault.address.toLowerCase(), 'the vault owns the repair deal');
    assert.equal(deal[1].toLowerCase(), wallets[3]!.account.address.toLowerCase(), 'placed with the provider outside the set');
    assert.equal(deal[13], 1, 'Active');
    assert.equal(await vault.read.budgetOfDeal([repaired]), repair.budgetId);
    assert.ok((await vault.read.budgets([repair.budgetId]))[6] < before, 'paid from the budget');
    assert.notEqual(repaired, lostDeal);

    // The new provider proves shard 1 on its own.
    await into(repaired, 0n);
    await services[3]!.tick();
    assert.equal(await escrow.read.proven([repaired, 0n]), true);

    // A second delegate does not pay again: it adopts the repair it reads from the chain.
    const other = (await readTickets(dirs[2]!))[0]!;
    const otherEvents: KeeperEvent[] = [];
    await new ShardKeeper({
      publicClient: publicClient as never, walletClient: wallets[2] as never, escrow: escrow.address, registry: registry.address,
      node: providers[2]!.libp2p, network: providers[2]!.network, sets: [ticketSet(other)], allowSameSubnet: true,
      payer: vaultPayer(publicClient as never, wallets[2] as never, other.ticket.body, send),
      adopt: adoptFromChain(publicClient as never, other.ticket.body),
      delegate: { waitMs: () => 0 }, onEvent: (e) => { otherEvents.push(e); },
    }).tick();
    assert.ok(otherEvents.some((e) => e.kind === 'adopted'), otherEvents.map((e) => e.kind).join(','));
    assert.equal(await escrow.read.dealCount(), repaired, 'no second deal');

    // The owner comes back: its keeper adopts the repair instead of opening its own.
    const ownerEvents: KeeperEvent[] = [];
    await new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: escrow.address, registry: registry.address,
      node: providers[3]!.libp2p, network: providers[3]!.network, sets: [set], allowSameSubnet: true,
      adopt: adoptFromChain(publicClient as never, repair.ticket!.body),
      onEvent: (e) => { ownerEvents.push(e); },
    }).tick();
    assert.ok(ownerEvents.some((e) => e.kind === 'adopted'), ownerEvents.map((e) => `${e.kind}:${e.detail}`).join(','));
    assert.equal(set.deals[1]!.dealId, repaired);
    assert.equal(await escrow.read.dealCount(), repaired, 'the owner paid nothing again');
  });

  it('unique replicas: the delegate whitens its rebuild with k_set from the ticket; the others derive the copy from the published nonce', async () => {
    const ownerNode = await node(new MemoryBlockstore());
    const providers = await Promise.all([0, 1, 2, 3].map(() => node(new MemoryBlockstore())));
    for (const p of providers) await p.dial(ownerNode.addresses[0] as string);
    for (let i = 0; i < providers.length; i++) for (let j = i + 1; j < providers.length; j++) await providers[i]!.dial(providers[j]!.addresses[0] as string);
    const put = await ownerNode.drive.putFile(new Uint8Array(randomBytes(150_000)), { name: 'hot.bin', policy: 'random' });
    const cids = await blocksOf(ownerNode.local, put.cap);
    const plan = await planErasure(await Promise.all(cids.map(async (c) => (await ownerNode.local.get(c)) as Uint8Array)), 1, 2);
    for (const [cid, bytes] of plan.parityBlocks) await ownerNode.network.put(cid, bytes);

    const token = await viem.deployContract('MockToken');
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const registry = await viem.deployContract('ProviderRegistry', [token.address, 1n, 0n, escrow.address, 1000]);
    const vault = await viem.deployContract('RepairVault', [escrow.address]);
    await token.write.mint([owner!.account.address, 100_000n]);
    const services = providers.map((p, i) => new ProviderService({
      publicClient: publicClient as never, walletClient: walletsU[i] as never, escrow: escrow.address, local: p.local, network: p.network, deals: [],
    }));
    for (let i = 0; i < 4; i++) {
      await token.write.mint([walletsU[i]!.account.address, 1_000n]);
      await token.write.approve([registry.address, 1n], { account: walletsU[i]!.account });
      await registry.write.register([providers[i]!.addresses[0] as string, 2n, 10, '0x5a5a', 1n], { account: walletsU[i]!.account });
      await new DealIntake({
        node: providers[i]!.libp2p, service: services[i]!, publicClient: publicClient as never, walletClient: walletsU[i] as never, escrow: escrow.address,
        minPricePerGiBEpoch: 2n, maxStake: 10n, acceptedTokens: [token.address], operator: `op-${i}`,
      }).start();
    }
    const setKey = replicaSetKey(new Uint8Array(randomBytes(32)), 'hot');
    const set: StoredSet = {
      id: 'hot', name: 'hot.bin', createdAt: new Date().toISOString(), layout: plan.layout, uniqueReplicas: 1,
      allowProviders: walletsU.map((w) => w!.account.address.toLowerCase()),
      terms: { epochs: 6n, epochBlocks: 30n, pricePerGiBEpoch: 5n, stake: 3n, challenges: 8, token: token.address },
      deals: plan.placement.map((_, index) => ({ index, dealId: null, provider: null })),
    };
    const ownerKeeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: escrow.address, registry: registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, replicaKey: () => setKey,
    });
    await ownerKeeper.tick();
    assert.equal(ownerKeeper.stats.placed, 3);
    const holders = set.deals.map((d) => d.provider!.address.toLowerCase());
    const outsider = walletsU.findIndex((w) => !holders.includes(w.account.address.toLowerCase()));

    const repair = await openRepair({
      publicClient: publicClient as never, walletClient: owner as never, chainId: await publicClient.getChainId(), vault: vault.address,
      escrow: escrow.address, registry: registry.address, setId: set.id, name: set.name, set, graceMs: 0, send,
    });
    assert.equal(repair.body.uniqueReplicas, true);
    const dirs = await Promise.all(providers.map(() => mkdtemp(join(tmpdir(), 'gd-repair-'))));
    for (let i = 0; i < 4; i++) await serveRepairTickets(providers[i]!.libp2p, dirs[i]!, walletsU[i]!.account.address);
    // without k_set the daemon does not sign a unique-replica ticket; with it, the ticket carries it
    assert.equal(await deliverTicket({ ...repair, body: repair.body }, ownerNode.identity, async () => ({ accepted: true })), false);
    assert.equal(await deliverTicket(repair, ownerNode.identity, (endpoint, t) => sendRepairTicket(ownerNode.libp2p, endpoint, t), setKey), true);
    assert.ok(repair.ticket!.body.replicaKey);

    // the owner goes away; the provider of shard 1 vanishes
    await ownerNode.stop();
    const into = async (dealId: bigint, e: bigint) => {
      const start = await escrow.read.epochStart([dealId, e]);
      const now = await publicClient.getBlockNumber();
      if (now <= start) await networkHelpers.mine(Number(start - now) + 1);
    };
    const lostAt = holders[1]!;
    const lostIdx = walletsU.findIndex((w) => w.account.address.toLowerCase() === lostAt);
    const keep = [0, 2].map((i) => walletsU.findIndex((w) => w.account.address.toLowerCase() === holders[i]));
    await into(set.deals[0]!.dealId!, 0n);
    for (const i of keep) await services[i]!.tick();
    await providers[lostIdx]!.stop();
    for (const e of [1n, 2n]) { await into(set.deals[0]!.dealId!, e); for (const i of keep) await services[i]!.tick(); }
    await into(set.deals[0]!.dealId!, 3n);

    // the holder of shard 0 repairs shard 1 from its own copy, whitened afresh with k_set from the ticket
    const d0 = keep[0]!;
    const held = (await readTickets(dirs[d0]!))[0]!;
    const events: KeeperEvent[] = [];
    const ts = ticketSet(held);
    await new ShardKeeper({
      publicClient: publicClient as never, walletClient: walletsU[d0] as never, escrow: escrow.address, registry: registry.address,
      node: providers[d0]!.libp2p, network: providers[d0]!.network, sets: [ts], allowSameSubnet: true,
      payer: vaultPayer(publicClient as never, walletsU[d0] as never, held.ticket.body, send),
      adopt: adoptFromChain(publicClient as never, held.ticket.body),
      replicaKey: () => Buffer.from(held.ticket.body.replicaKey!, 'hex'),
      delegate: { waitMs: () => 0 }, onEvent: (e) => { events.push(e); },
    }).tick();
    assert.ok(events.some((e) => e.kind === 'replaced'), events.map((e) => `${e.kind}:${e.detail}`).join(' | '));
    const repaired = await escrow.read.dealCount();
    const deal = await escrow.read.deals([repaired]);
    assert.equal(deal[0].toLowerCase(), vault.address.toLowerCase());
    assert.equal(deal[1].toLowerCase(), walletsU[outsider]!.account.address.toLowerCase());
    const theirs = ts.deals[1]!.replica!;
    assert.ok(!set.deals.some((d) => d.replica?.nonce === theirs.nonce), 'a fresh copy, not an old one');

    // the new provider proves its own whitened copy
    await into(repaired, 0n);
    await services[outsider]!.tick();
    assert.equal(await escrow.read.proven([repaired, 0n]), true);

    // the other holder adopts the repair, deriving the same copy from the nonce in RepairOpened
    const d2 = keep[1]!;
    const other = (await readTickets(dirs[d2]!))[0]!;
    const otherSet = ticketSet(other);
    const otherEvents: KeeperEvent[] = [];
    await new ShardKeeper({
      publicClient: publicClient as never, walletClient: walletsU[d2] as never, escrow: escrow.address, registry: registry.address,
      node: providers[d2]!.libp2p, network: providers[d2]!.network, sets: [otherSet], allowSameSubnet: true,
      payer: vaultPayer(publicClient as never, walletsU[d2] as never, other.ticket.body, send),
      adopt: adoptFromChain(publicClient as never, other.ticket.body),
      replicaKey: () => Buffer.from(other.ticket.body.replicaKey!, 'hex'),
      delegate: { waitMs: () => 0 }, onEvent: (e) => { otherEvents.push(e); },
    }).tick();
    assert.ok(otherEvents.some((e) => e.kind === 'adopted'), otherEvents.map((e) => e.kind).join(','));
    assert.equal(await escrow.read.dealCount(), repaired, 'no second deal');
    assert.deepEqual(otherSet.deals[1]!.replica, theirs);
  });

  it('unlinkable + unique replicas: a delegate pads its whitened rebuild to the bucket, so it matches a ticket issued before the unlinkable flag', async () => {
    const ownerNode = await node(new MemoryBlockstore());
    const providers = await Promise.all([0, 1, 2, 3].map(() => node(new MemoryBlockstore())));
    for (const p of providers) await p.dial(ownerNode.addresses[0] as string);
    for (let i = 0; i < providers.length; i++) for (let j = i + 1; j < providers.length; j++) await providers[i]!.dial(providers[j]!.addresses[0] as string);
    const put = await ownerNode.drive.putFile(new Uint8Array(randomBytes(150_000)), { name: 'private.bin', policy: 'random' });
    const cids = await blocksOf(ownerNode.local, put.cap);
    const plan = await planErasure(await Promise.all(cids.map(async (c) => (await ownerNode.local.get(c)) as Uint8Array)), 1, 2);
    for (const [cid, bytes] of plan.parityBlocks) await ownerNode.network.put(cid, bytes);

    const token = await viem.deployContract('MockToken');
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const registry = await viem.deployContract('ProviderRegistry', [token.address, 1n, 0n, escrow.address, 1000]);
    const vault = await viem.deployContract('RepairVault', [escrow.address]);
    await token.write.mint([owner!.account.address, 10n ** 22n]);
    const services = providers.map((p, i) => new ProviderService({
      publicClient: publicClient as never, walletClient: walletsP[i] as never, escrow: escrow.address, local: p.local, network: p.network, deals: [],
    }));
    for (let i = 0; i < 4; i++) {
      await token.write.mint([walletsP[i]!.account.address, 1_000n]);
      await token.write.approve([registry.address, 1n], { account: walletsP[i]!.account });
      await registry.write.register([providers[i]!.addresses[0] as string, 2n, 10, '0x5a5a', 1n], { account: walletsP[i]!.account });
      await new DealIntake({
        node: providers[i]!.libp2p, service: services[i]!, publicClient: publicClient as never, walletClient: walletsP[i] as never, escrow: escrow.address,
        minPricePerGiBEpoch: 2n, maxStake: 10n, acceptedTokens: [token.address], operator: `op-${i}`,
      }).start();
    }

    // the owner places an unlinkable hot pin from fresh deal wallets: whitened copies, each padded to a bucket
    let state = { next: 0, wallets: [] as never[] } as { next: number; wallets: { index: number; address: Hex; funded: string }[] };
    const pool = new DealWalletPool({
      ownerKey: `0x${randomBytes(32).toString('hex')}` as Hex, publicClient: publicClient as never, main: owner as never, rpcUrl: '',
      transport: custom(ethereum) as never, token: token.address, escrow: escrow.address, state: state as never, save: async (x) => { state = x as never; },
      poolSize: 3, fundingDelay: { minMs: 0, maxMs: 0 }, firstDealDelay: { minMs: 0, maxMs: 0 }, ethTopUp: 10n ** 17n,
    });
    await pool.tick();
    const setKey = replicaSetKey(new Uint8Array(randomBytes(32)), 'private');
    const set: StoredSet = {
      id: 'private', name: 'private.bin', createdAt: new Date().toISOString(), layout: plan.layout, unlinkable: true, uniqueReplicas: 1,
      allowProviders: walletsP.map((w) => w!.account.address.toLowerCase()),
      terms: { epochs: 6n, epochBlocks: 30n, pricePerGiBEpoch: 5n, stake: 3n, challenges: 8, token: token.address },
      deals: plan.placement.map((_, index) => ({ index, dealId: null, provider: null })),
    };
    const ownerKeeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: escrow.address, registry: registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, dealWallets: pool, replicaKey: () => setKey,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 },
    });
    await ownerKeeper.tick();
    assert.equal(ownerKeeper.stats.placed, 3);
    const placedSegments = Number((await escrow.read.deals([set.deals[0]!.dealId!]))[4]);
    assert.equal(placedSegments, bucketSegments(placedSegments), 'the owner padded to a bucket');
    const holders = set.deals.map((d) => d.provider!.address.toLowerCase());
    const outsider = walletsP.findIndex((w) => !holders.includes(w.account.address.toLowerCase()));

    const repair = await openRepair({
      publicClient: publicClient as never, walletClient: owner as never, chainId: await publicClient.getChainId(), vault: vault.address,
      escrow: escrow.address, registry: registry.address, setId: set.id, name: set.name, set, graceMs: 0, send,
    });
    assert.equal(repair.body.unlinkable, true, 'a ticket from now on says the pin pads its shards');
    // a ticket issued before the flag existed: delegates must read the padding from the shards
    const { unlinkable: _flag, ...legacyBody } = repair.body;
    const legacy = { ...repair, body: legacyBody as typeof repair.body };
    const dirs = await Promise.all(providers.map(() => mkdtemp(join(tmpdir(), 'gd-repair-'))));
    for (let i = 0; i < 4; i++) await serveRepairTickets(providers[i]!.libp2p, dirs[i]!, walletsP[i]!.account.address);
    assert.equal(await deliverTicket(legacy, ownerNode.identity, (endpoint, t) => sendRepairTicket(ownerNode.libp2p, endpoint, t), setKey), true);

    // the owner goes away; the provider of shard 1 vanishes and its deal fails
    await ownerNode.stop();
    const into = async (dealId: bigint, e: bigint) => {
      const start = await escrow.read.epochStart([dealId, e]);
      const now = await publicClient.getBlockNumber();
      if (now <= start) await networkHelpers.mine(Number(start - now) + 1);
    };
    const lostIdx = walletsP.findIndex((w) => w.account.address.toLowerCase() === holders[1]);
    const keep = [0, 2].map((i) => walletsP.findIndex((w) => w.account.address.toLowerCase() === holders[i]));
    await into(set.deals[0]!.dealId!, 0n);
    for (const i of keep) await services[i]!.tick();
    await providers[lostIdx]!.stop();
    for (const e of [1n, 2n]) { await into(set.deals[0]!.dealId!, e); for (const i of keep) await services[i]!.tick(); }
    await into(set.deals[0]!.dealId!, 3n);

    // a delegate rebuilds shard 1, whitens it with k_set, pads it like the owner did, and the vault pays
    const d0 = keep[0]!;
    const held = (await readTickets(dirs[d0]!))[0]!;
    assert.equal(held.ticket.body.unlinkable, undefined, 'the delegate holds a ticket without the flag');
    const ts = ticketSet(held);
    assert.equal(ts.unlinkable, true, 'read from the bucket-sized shards');
    const events: KeeperEvent[] = [];
    await new ShardKeeper({
      publicClient: publicClient as never, walletClient: walletsP[d0] as never, escrow: escrow.address, registry: registry.address,
      node: providers[d0]!.libp2p, network: providers[d0]!.network, sets: [ts], allowSameSubnet: true,
      payer: vaultPayer(publicClient as never, walletsP[d0] as never, held.ticket.body, send),
      adopt: adoptFromChain(publicClient as never, held.ticket.body),
      replicaKey: () => Buffer.from(held.ticket.body.replicaKey!, 'hex'),
      repairSpread: { minMs: 0, maxMs: 0 }, delegate: { waitMs: () => 0 }, onEvent: (e) => { events.push(e); },
    }).tick();
    assert.ok(events.some((e) => e.kind === 'replaced'), events.map((e) => `${e.kind}:${e.detail}`).join(' | '));
    const repaired = await escrow.read.dealCount();
    const deal = await escrow.read.deals([repaired]);
    assert.equal(deal[0].toLowerCase(), vault.address.toLowerCase(), 'the vault owns the repair deal');
    assert.equal(deal[1].toLowerCase(), walletsP[outsider]!.account.address.toLowerCase());
    assert.equal(Number(deal[4]), placedSegments, 'the same bucket as the owner placed');

    // the new provider proves its padded, whitened copy
    await into(repaired, 0n);
    await services[outsider]!.tick();
    assert.equal(await escrow.read.proven([repaired, 0n]), true);
  });

  it('unlinkable without unique replicas, ticket flagged unlinkable: the padded root matches; a malformed ticket next to it stops nothing', async () => {
    const ownerNode = await node(new MemoryBlockstore());
    const providers = await Promise.all([0, 1, 2, 3].map(() => node(new MemoryBlockstore())));
    for (const p of providers) await p.dial(ownerNode.addresses[0] as string);
    for (let i = 0; i < providers.length; i++) for (let j = i + 1; j < providers.length; j++) await providers[i]!.dial(providers[j]!.addresses[0] as string);
    const put = await ownerNode.drive.putFile(new Uint8Array(randomBytes(150_000)), { name: 'plain.bin', policy: 'random' });
    const cids = await blocksOf(ownerNode.local, put.cap);
    const plan = await planErasure(await Promise.all(cids.map(async (c) => (await ownerNode.local.get(c)) as Uint8Array)), 1, 2);
    for (const [cid, bytes] of plan.parityBlocks) await ownerNode.network.put(cid, bytes);

    const token = await viem.deployContract('MockToken');
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const registry = await viem.deployContract('ProviderRegistry', [token.address, 1n, 0n, escrow.address, 1000]);
    const vault = await viem.deployContract('RepairVault', [escrow.address]);
    await token.write.mint([owner!.account.address, 10n ** 22n]);
    const services = providers.map((p, i) => new ProviderService({
      publicClient: publicClient as never, walletClient: walletsQ[i] as never, escrow: escrow.address, local: p.local, network: p.network, deals: [],
    }));
    for (let i = 0; i < 4; i++) {
      await token.write.mint([walletsQ[i]!.account.address, 1_000n]);
      await token.write.approve([registry.address, 1n], { account: walletsQ[i]!.account });
      await registry.write.register([providers[i]!.addresses[0] as string, 2n, 10, '0x5a5a', 1n], { account: walletsQ[i]!.account });
      await new DealIntake({
        node: providers[i]!.libp2p, service: services[i]!, publicClient: publicClient as never, walletClient: walletsQ[i] as never, escrow: escrow.address,
        minPricePerGiBEpoch: 2n, maxStake: 10n, acceptedTokens: [token.address], operator: `op-${i}`,
      }).start();
    }
    let state = { next: 0, wallets: [] as never[] } as { next: number; wallets: { index: number; address: Hex; funded: string }[] };
    const pool = new DealWalletPool({
      ownerKey: `0x${randomBytes(32).toString('hex')}` as Hex, publicClient: publicClient as never, main: owner as never, rpcUrl: '',
      transport: custom(ethereum) as never, token: token.address, escrow: escrow.address, state: state as never, save: async (x) => { state = x as never; },
      poolSize: 3, fundingDelay: { minMs: 0, maxMs: 0 }, firstDealDelay: { minMs: 0, maxMs: 0 }, ethTopUp: 10n ** 17n,
    });
    await pool.tick();
    // unlinkable, but the copies are plain: the ticket tags shards by their padded storage roots
    const set: StoredSet = {
      id: 'plainpad', name: 'plain.bin', createdAt: new Date().toISOString(), layout: plan.layout, unlinkable: true,
      allowProviders: walletsQ.map((w) => w!.account.address.toLowerCase()),
      terms: { epochs: 6n, epochBlocks: 30n, pricePerGiBEpoch: 5n, stake: 3n, challenges: 8, token: token.address },
      deals: plan.placement.map((_, index) => ({ index, dealId: null, provider: null })),
    };
    const ownerKeeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: escrow.address, registry: registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, dealWallets: pool,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 },
    });
    await ownerKeeper.tick();
    assert.equal(ownerKeeper.stats.placed, 3);
    const lostRoot = (await escrow.read.deals([set.deals[1]!.dealId!]))[3];
    const placedSegments = Number((await escrow.read.deals([set.deals[1]!.dealId!]))[4]);
    assert.equal(placedSegments, bucketSegments(placedSegments));
    const holders = set.deals.map((d) => d.provider!.address.toLowerCase());
    const outsider = walletsQ.findIndex((w) => !holders.includes(w.account.address.toLowerCase()));

    const repair = await openRepair({
      publicClient: publicClient as never, walletClient: owner as never, chainId: await publicClient.getChainId(), vault: vault.address,
      escrow: escrow.address, registry: registry.address, setId: set.id, name: set.name, set, graceMs: 0, send,
    });
    assert.equal(repair.body.unlinkable, true);
    assert.equal(repair.body.uniqueReplicas, undefined);
    const dirs = await Promise.all(providers.map(() => mkdtemp(join(tmpdir(), 'gd-repair-'))));
    for (let i = 0; i < 4; i++) await serveRepairTickets(providers[i]!.libp2p, dirs[i]!, walletsQ[i]!.account.address);
    assert.equal(await deliverTicket(repair, ownerNode.identity, (endpoint, t) => sendRepairTicket(ownerNode.libp2p, endpoint, t)), true);

    // a peer pushes a malformed ticket (a segment count a bucket function would choke on) straight into the store
    const lostIdx = walletsQ.findIndex((w) => w.account.address.toLowerCase() === holders[1]);
    const keep = [0, 2].map((i) => walletsQ.findIndex((w) => w.account.address.toLowerCase() === holders[i]));
    const d0 = keep[0]!;
    const good = (await readTickets(dirs[d0]!))[0]!;
    const bad = JSON.parse(JSON.stringify(good)) as typeof good;
    (bad.ticket.body as { budgetId: string }).budgetId = 'ee'.repeat(32);
    (bad.ticket.body.shards[0] as { segmentCount: number }).segmentCount = 1.5;
    await writeTickets(dirs[d0]!, [bad, good]);
    const refused: string[] = [];
    const watcher = new RepairWatcher({
      repoPath: dirs[d0]!, publicClient: publicClient as never, walletClient: walletsQ[d0] as never, node: providers[d0]!.libp2p,
      network: providers[d0]!.network, allowSameSubnet: true, log: (l) => { refused.push(l); },
    });
    await watcher.refresh();
    assert.equal(watcher.count, 1, 'the good ticket got its keeper although a malformed one came first');
    watcher.stop();
    assert.ok(refused.some((l) => l.includes('not kept')), refused.join(' | '));
    assert.equal(refused.length, 1, 'only the malformed ticket is refused');

    // the owner goes away; the holder of shard 1 vanishes and its deal fails
    await ownerNode.stop();
    const into = async (dealId: bigint, e: bigint) => {
      const start = await escrow.read.epochStart([dealId, e]);
      const now = await publicClient.getBlockNumber();
      if (now <= start) await networkHelpers.mine(Number(start - now) + 1);
    };
    await into(set.deals[0]!.dealId!, 0n);
    for (const i of keep) await services[i]!.tick();
    await providers[lostIdx]!.stop();
    for (const e of [1n, 2n]) { await into(set.deals[0]!.dealId!, e); for (const i of keep) await services[i]!.tick(); }
    await into(set.deals[0]!.dealId!, 3n);

    // the delegate rebuilds shard 1, pads it to the bucket and opens the repair at once (no privacy spread for a vault repair)
    const ts = ticketSet(good);
    assert.equal(ts.unlinkable, true);
    const events: KeeperEvent[] = [];
    await new ShardKeeper({
      publicClient: publicClient as never, walletClient: walletsQ[d0] as never, escrow: escrow.address, registry: registry.address,
      node: providers[d0]!.libp2p, network: providers[d0]!.network, sets: [ts], allowSameSubnet: true,
      payer: vaultPayer(publicClient as never, walletsQ[d0] as never, good.ticket.body, send),
      adopt: adoptFromChain(publicClient as never, good.ticket.body),
      delegate: { waitMs: () => 0 }, onEvent: (e) => { events.push(e); }, // no spread options: the defaults would be minutes
    }).tick();
    assert.ok(events.some((e) => e.kind === 'replaced'), events.map((e) => `${e.kind}:${e.detail}`).join(' | '));
    const repaired = await escrow.read.dealCount();
    const deal = await escrow.read.deals([repaired]);
    assert.equal(deal[0].toLowerCase(), vault.address.toLowerCase());
    assert.equal(deal[1].toLowerCase(), walletsQ[outsider]!.account.address.toLowerCase());
    assert.equal(deal[3], lostRoot, 'the same padded root the owner placed');
    assert.equal(Number(deal[4]), placedSegments);
    // the repair keeps the set's own terms (an older 30-block / 8-challenge set stays one) and challenges a padded shard
    // in proportion to its padding, exactly as the owner's placement did
    const realSegments = (await Promise.all(shardBlocks(plan.layout, 1).map(async (c) => ((await ownerNode.local.get(c)) as Uint8Array).length)))
      .reduce((n, len) => n + Math.max(1, Math.ceil(len / 1024)), 0);
    assert.equal(deal[6], 30n, 'epoch length from the set, not from today\'s tier');
    assert.equal(deal[14], challengesForShard(8, realSegments, placedSegments));
    assert.ok(deal[14] > 8, 'a padded shard gets more challenges');
    assert.equal((await escrow.read.deals([set.deals[1]!.dealId!]))[14], deal[14], 'the same as the owner placed');
    await into(repaired, 0n);
    await services[outsider]!.tick();
    assert.equal(await escrow.read.proven([repaired, 0n]), true);
  });
});
