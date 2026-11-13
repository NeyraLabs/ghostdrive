/**
 * Failure cases, end to end on a Hardhat chain with real libp2p nodes: deal wallets that a failed
 * placement used up for ever, a lost copy that one operator could not replace, and a provider that one tiny slash
 * unlisted for good because its bond was exactly MIN_STAKE.
 */
import assert from 'node:assert/strict';
import { describe, it, after } from 'node:test';
import { randomBytes } from 'node:crypto';
import { network } from 'hardhat';
import { custom, zeroAddress, type Hex } from 'viem';
import { lpStream } from '@libp2p/utils';
import { MemoryBlockstore, blocksOf, planErasure } from '../../protocol/dist/index.js';
import {
  DEAL_OFFER_PROTOCOL, DEAL_PREFLIGHT_PROTOCOL, DealIntake, DealWalletPool, GhostNode, ProviderService, ShardKeeper, StakeWatch, readListings, sendDealOffer, type KeeperEvent, type StoredSet,
} from '../../node/dist/index.js';

const { viem, networkHelpers, provider: ethereum } = await network.create();
const publicClient = await viem.getPublicClient();
const [owner, ...wallets0] = await viem.getWalletClients();
const walletsR = wallets0.slice(4, 8);
const walletsS = wallets0.slice(8, 9);
const walletsG = wallets0.slice(9, 12);
const walletsH = wallets0.slice(12, 19);
const [, , , walletsI0, walletsI1, walletsI2] = wallets0; // reused below on fresh registries

const nodes: GhostNode[] = [];
after(async () => { await Promise.all(nodes.map((n) => n.stop().catch(() => undefined))); });

async function node(store: MemoryBlockstore): Promise<GhostNode> {
  const n = await GhostNode.create({
    listen: ['/ip4/127.0.0.1/tcp/0'], identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)), blocks: store,
  });
  nodes.push(n);
  return n;
}

describe('keeper resilience', () => {
  it('one operator: failed placements use no deal wallet up, the pin is placed, and a lost copy is replaced on the same operator', async () => {
    const ownerNode = await node(new MemoryBlockstore());
    const providers = await Promise.all([0, 1, 2, 3].map(() => node(new MemoryBlockstore())));
    for (const p of providers) await p.dial(ownerNode.addresses[0] as string);
    for (let i = 0; i < providers.length; i++) for (let j = i + 1; j < providers.length; j++) await providers[i]!.dial(providers[j]!.addresses[0] as string);
    const put = await ownerNode.drive.putFile(new Uint8Array(randomBytes(120_000)), { name: 'hot.bin', policy: 'random' });
    const cids = await blocksOf(ownerNode.local, put.cap);
    const plan = await planErasure(await Promise.all(cids.map(async (c) => (await ownerNode.local.get(c)) as Uint8Array)), 1, 2);
    for (const [cid, bytes] of plan.parityBlocks) await ownerNode.network.put(cid, bytes);

    const token = await viem.deployContract('MockToken');
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const registry = await viem.deployContract('ProviderRegistry', [token.address, 1n, 0n, escrow.address, 1000]);
    await token.write.mint([owner!.account.address, 10n ** 22n]);
    const services = providers.map((p, i) => new ProviderService({
      publicClient: publicClient as never, walletClient: walletsR[i] as never, escrow: escrow.address, local: p.local, network: p.network, deals: [],
    }));
    const register = async (i: number) => {
      await token.write.mint([walletsR[i]!.account.address, 1_000n]);
      await token.write.approve([registry.address, 1n], { account: walletsR[i]!.account });
      await registry.write.register([providers[i]!.addresses[0] as string, 2n, 10, '0x5a5a', 1n], { account: walletsR[i]!.account });
      // the whole set is one operator
      await new DealIntake({
        node: providers[i]!.libp2p, service: services[i]!, publicClient: publicClient as never, walletClient: walletsR[i] as never, escrow: escrow.address,
        minPricePerGiBEpoch: 2n, maxStake: 10n, acceptedTokens: [token.address], operator: 'operator-one',
      }).start();
    };

    let state = { next: 0, wallets: [] } as { next: number; wallets: { index: number; sets: string[]; pending?: string; busy: boolean }[] };
    const pool = new DealWalletPool({
      ownerKey: `0x${randomBytes(32).toString('hex')}` as Hex, publicClient: publicClient as never, main: owner as never, rpcUrl: '',
      transport: custom(ethereum) as never, token: token.address, escrow: escrow.address, state: state as never, save: async (x) => { state = x as never; },
      poolSize: 3, fundingDelay: { minMs: 0, maxMs: 0 }, firstDealDelay: { minMs: 0, maxMs: 0 }, ethTopUp: 10n ** 17n,
    });
    await pool.tick();
    const set: StoredSet = {
      id: 'oneoperator', name: 'hot.bin', createdAt: new Date().toISOString(), layout: plan.layout, unlinkable: true,
      allowProviders: walletsR.map((w) => w!.account.address.toLowerCase()),
      terms: { epochs: 6n, epochBlocks: 30n, pricePerGiBEpoch: 5n, stake: 3n, challenges: 8, token: token.address },
      deals: plan.placement.map((_, index) => ({ index, dealId: null, provider: null })),
    };
    const events: KeeperEvent[] = [];
    const keeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: escrow.address, registry: registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, dealWallets: pool,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 }, onEvent: (e) => { events.push(e); },
    });
    const log = () => events.map((e) => `${e.kind}:${e.detail}`).join(' | ');

    // No provider is listed yet: every pass takes a wallet and gives it back unused (without this every wallet in the pool was burned)
    for (let i = 0; i < 4; i++) await keeper.tick();
    assert.ok(events.some((e) => e.kind === 'unreplaceable' && /0 listed/.test(e.detail)), log());
    assert.ok(state.wallets.every((w) => w.sets.length === 0 && !w.pending && !w.busy), JSON.stringify(state.wallets));

    // The providers register: the pin is placed with three distinct fresh wallets, flagged as one operator.
    for (let i = 0; i < 3; i++) await register(i);
    await keeper.tick();
    assert.equal(keeper.stats.placed, 3, log());
    assert.ok(events.some((e) => e.kind === 'cohort-risk'), log());
    const payers = state.wallets.filter((w) => w.sets.includes('oneoperator'));
    assert.equal(payers.length, 3, 'one committed wallet per deal');

    // Provider 1 vanishes; its deal fails; a fourth provider of the same operator joins and takes the copy.
    await register(3);
    const into = async (dealId: bigint, e: bigint) => {
      const start = await escrow.read.epochStart([dealId, e]);
      const now = await publicClient.getBlockNumber();
      if (now <= start) await networkHelpers.mine(Number(start - now) + 1);
    };
    const lostDeal = set.deals[1]!.dealId!;
    const lostIndex = walletsR.findIndex((w) => w.account.address.toLowerCase() === set.deals[1]!.provider!.address.toLowerCase());
    await into(lostDeal, 0n);
    for (const s of services) await s.tick();
    await providers[lostIndex]!.stop();
    for (const e of [1n, 2n, 3n]) { await into(lostDeal, e); for (let i = 0; i < 4; i++) if (i !== lostIndex) await services[i]!.tick(); }
    await into(lostDeal, 4n);
    // the wallet that paid the lost deal never pays this file again and the others are busy: the pool grows by one,
    // funded on its own round (the daemon runs pool.tick every minute)
    for (let i = 0; i < 4 && keeper.stats.replaced === 0; i++) { await keeper.tick(); await pool.tick(); }
    assert.ok(events.some((e) => e.kind === 'waiting'), log());
    assert.equal(keeper.stats.replaced, 1, log());
    const newHolder = set.deals[1]!.provider!.address.toLowerCase();
    assert.notEqual(newHolder, walletsR[lostIndex]!.account.address.toLowerCase());
    assert.ok(!events.some((e) => e.kind === 'unreplaceable' && e.index === 1 && /hold other shards/.test(e.detail) && !/0 listed/.test(e.detail)), log());
  });

  it('a bond of exactly MIN_STAKE is unlisted by one tiny slash; the stake watch puts it back with a margin', async () => {
    const ownerNode = await node(new MemoryBlockstore());
    const prov = await node(new MemoryBlockstore());
    await prov.dial(ownerNode.addresses[0] as string);
    const w = walletsS[0]!;
    const token = await viem.deployContract('MockToken');
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const MIN = 100n;
    const registry = await viem.deployContract('ProviderRegistry', [token.address, MIN, 0n, escrow.address, 1000]);
    await token.write.mint([owner!.account.address, 10n ** 22n]);
    await token.write.mint([w.account.address, 1_000n]);
    await token.write.approve([registry.address, MIN], { account: w.account });
    await registry.write.register([prov.addresses[0] as string, 2n, 10, '0x5a5a', MIN], { account: w.account });
    const service = new ProviderService({ publicClient: publicClient as never, walletClient: w as never, escrow: escrow.address, local: prov.local, network: prov.network, deals: [] });
    await new DealIntake({ node: prov.libp2p, service, publicClient: publicClient as never, walletClient: w as never, escrow: escrow.address, minPricePerGiBEpoch: 1n, maxStake: 10n, acceptedTokens: [token.address] }).start();

    // one deal, accepted, never proven: it fails and the registry slashes 10 % of the bond, capped at the deal's value
    const put = await ownerNode.drive.putFile(new Uint8Array(randomBytes(20_000)), { name: 'x.bin', policy: 'random' });
    const cids = await blocksOf(ownerNode.local, put.cap);
    const plan = await planErasure(await Promise.all(cids.map(async (c) => (await ownerNode.local.get(c)) as Uint8Array)), 1, 0);
    const { StorageTree, shardBlocks } = await import('../../protocol/dist/index.js');
    const byCid = new Map<string, Uint8Array>(await Promise.all(cids.map(async (c) => [c, (await ownerNode.local.get(c)) as Uint8Array] as [string, Uint8Array])));
    const c = (await StorageTree.build(shardBlocks(plan.layout, 0).map((cid) => byCid.get(cid)!))).commitment();
    await token.write.approve([escrow.address, 60n], { account: owner!.account });
    await escrow.write.createDeal([w.account.address, token.address, `0x${c.root}` as Hex, BigInt(c.segmentCount), 6n, 30n, 10n, 0n, 8], { account: owner!.account });
    const id = await escrow.read.dealCount();
    const reply = await sendDealOffer(ownerNode.libp2p, prov.addresses[0]!, { v: 1, escrow: escrow.address, dealId: String(id), shard: { layout: plan.layout, index: 0 } });
    assert.equal(reply.accepted, true, reply.reason);
    const start = await escrow.read.epochStart([id, 3n]);
    await networkHelpers.mine(Number(start - (await publicClient.getBlockNumber())) + 1);
    await escrow.write.settle([id, 10n]);
    assert.equal((await escrow.read.deals([id]))[13], 2, 'Failed');
    await registry.write.slash([w.account.address, id]);
    const listed = async () => (await readListings(publicClient as never, registry.address)).some((l) => l.address.toLowerCase() === w.account.address.toLowerCase());
    assert.equal(await listed(), false, 'unlisted by a slash of a few units');

    const lines: string[] = [];
    const watch = new StakeWatch({ publicClient: publicClient as never, walletClient: w as never, registry: registry.address, log: (l) => lines.push(l) });
    const status = await watch.check();
    assert.equal(status.state, 'listed', lines.join(' | '));
    assert.equal(await listed(), true, 'listed again');
    const p = await registry.read.providerOf([w.account.address]);
    assert.ok(p.stake >= MIN + MIN / 4n, `bond ${p.stake} has a margin`);
    assert.ok(lines.some((l) => /unlisted/.test(l)) && lines.some((l) => /restaked/.test(l)), lines.join(' | '));
  });

  it('an unlinkable pin refused for gas (preflight) spends no deal wallet and is placed minutes after a top-up', async () => {
    const ownerStore = new MemoryBlockstore();
    const ownerNode = await node(ownerStore);
    const prov = await node(new MemoryBlockstore());
    await prov.dial(ownerNode.addresses[0] as string);
    const w = walletsG[0]!;
    const token = await viem.deployContract('MockToken');
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const registry = await viem.deployContract('ProviderRegistry', [token.address, 1n, 0n, escrow.address, 1000]);
    await token.write.mint([owner!.account.address, 10n ** 22n]);
    await token.write.mint([w.account.address, 1_000n]);
    await token.write.approve([registry.address, 1n], { account: w.account });
    await registry.write.register([prov.addresses[0] as string, 2n, 10, '0x5a5a', 1n], { account: w.account });
    const service = new ProviderService({ publicClient: publicClient as never, walletClient: w as never, escrow: escrow.address, local: prov.local, network: prov.network, deals: [] });
    // the refusal case: the wallet would prove for under 72 h with this deal, until someone tops it up
    let toppedUp = false;
    let refreshed = 0;
    await new DealIntake({
      node: prov.libp2p, service, publicClient: publicClient as never, walletClient: w as never, escrow: escrow.address,
      minPricePerGiBEpoch: 1n, maxStake: 10n, acceptedTokens: [token.address], temporaryRetryMs: 1_500, preflightCacheMs: 0,
      gasRefusal: () => (toppedUp ? null : 'not enough gas: with this deal the wallet proves for 0.6 h, below 72 h; top it up first'),
      refreshGas: async () => { refreshed++; },
    }).start();

    const put = await ownerNode.drive.putFile(new Uint8Array(randomBytes(20_000)), { name: 'g.bin', policy: 'random' });
    const cids = await blocksOf(ownerNode.local, put.cap);
    const plan = await planErasure(await Promise.all(cids.map(async (c) => (await ownerNode.local.get(c)) as Uint8Array)), 1, 0);
    let state = { next: 0, wallets: [] } as { next: number; wallets: { index: number; sets: string[]; pending?: string; busy: boolean }[] };
    const pool = new DealWalletPool({
      ownerKey: `0x${randomBytes(32).toString('hex')}` as Hex, publicClient: publicClient as never, main: owner as never, rpcUrl: '',
      transport: custom(ethereum) as never, token: token.address, escrow: escrow.address, state: state as never, save: async (x) => { state = x as never; },
      poolSize: 2, fundingDelay: { minMs: 0, maxMs: 0 }, firstDealDelay: { minMs: 0, maxMs: 0 }, ethTopUp: 10n ** 17n,
    });
    await pool.tick();
    const set: StoredSet = {
      id: 'gasretry', name: 'g.bin', createdAt: new Date().toISOString(), layout: plan.layout, unlinkable: true,
      allowProviders: [w.account.address.toLowerCase()],
      terms: { epochs: 6n, epochBlocks: 30n, pricePerGiBEpoch: 5n, stake: 3n, challenges: 8, token: token.address },
      deals: plan.placement.map((_, index) => ({ index, dealId: null, provider: null })),
    };
    const events: KeeperEvent[] = [];
    const keeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: escrow.address, registry: registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, dealWallets: pool,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 },
      // the cooldown stays the hour; the provider's retry (shortened here) is what brings it back
      minRetryMs: 1_000, onEvent: (e) => { events.push(e); },
    });
    const log = () => events.map((e) => `${e.kind}:${e.detail}`).join(' | ');
    const deals0 = await escrow.read.dealCount();
    const blocks0 = ownerStore.size;

    for (let i = 0; i < 3; i++) await keeper.tick();
    assert.equal(ownerStore.size, blocks0, 'a preflight no whitens no copy');
    assert.equal(keeper.stats.placed, 0, log());
    assert.ok(events.some((e) => e.kind === 'refused' && /before any transaction: not enough gas/.test(e.detail)), log());
    assert.ok(events.some((e) => e.kind === 'unreplaceable' && /1 refused recently/.test(e.detail)), log());
    assert.equal(await escrow.read.dealCount(), deals0, 'a preflight no opens no deal');
    assert.ok(state.wallets.every((w2) => w2.sets.length === 0 && !w2.pending && !w2.busy), `no deal wallet spent: ${JSON.stringify(state.wallets)}`);
    assert.ok(refreshed >= 1, 'the provider re-read its wallet before answering');

    toppedUp = true;
    await new Promise((r) => setTimeout(r, 1_700));
    await keeper.tick();
    assert.equal(keeper.stats.placed, 1, log());
    assert.equal(state.wallets.filter((w2) => w2.sets.includes('gasretry')).length, 1, 'exactly one deal wallet paid');
  });

  it('a refund the escrow owes the main wallet (a cancelled offer) is withdrawn by the keeper', async () => {
    const ownerNode = await node(new MemoryBlockstore());
    const prov = await node(new MemoryBlockstore());
    await prov.dial(ownerNode.addresses[0] as string);
    const w = walletsG[1]!;
    const token = await viem.deployContract('MockToken');
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const registry = await viem.deployContract('ProviderRegistry', [token.address, 1n, 0n, escrow.address, 1000]);
    await token.write.mint([owner!.account.address, 10n ** 22n]);
    await token.write.mint([w.account.address, 1_000n]);
    await token.write.approve([registry.address, 1n], { account: w.account });
    await registry.write.register([prov.addresses[0] as string, 2n, 10, '0x5a5a', 1n], { account: w.account });
    // the terms pass the preflight, but the provider cannot fetch the shard: the offer is refused after createDeal
    const service = { dealIds: [], local: prov.local, prepare: async () => { throw new Error('fetch timed out'); } };
    await new DealIntake({
      node: prov.libp2p, service: service as never, publicClient: publicClient as never, walletClient: w as never, escrow: escrow.address,
      minPricePerGiBEpoch: 1n, maxStake: 10n, acceptedTokens: [token.address], temporaryRetryMs: 1,
    }).start();
    await prov.libp2p.unhandle(DEAL_PREFLIGHT_PROTOCOL); // a provider from before the preflight
    const put = await ownerNode.drive.putFile(new Uint8Array(randomBytes(20_000)), { name: 'r.bin', policy: 'random' });
    const cids = await blocksOf(ownerNode.local, put.cap);
    const plan = await planErasure(await Promise.all(cids.map(async (c) => (await ownerNode.local.get(c)) as Uint8Array)), 1, 0);
    const set: StoredSet = {
      id: 'refund', name: 'r.bin', createdAt: new Date().toISOString(), layout: plan.layout,
      allowProviders: [w.account.address.toLowerCase()],
      terms: { epochs: 6n, epochBlocks: 30n, pricePerGiBEpoch: 5n, stake: 3n, challenges: 8, token: token.address },
      deals: plan.placement.map((_, index) => ({ index, dealId: null, provider: null })),
    };
    const events: KeeperEvent[] = [];
    const keeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: escrow.address, registry: registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, minRetryMs: 1, onEvent: (e) => { events.push(e); },
    });
    const log = () => events.map((e) => `${e.kind}:${e.detail}`).join(' | ');
    const deals0 = await escrow.read.dealCount();
    await keeper.tick();
    assert.ok(events.some((e) => e.kind === 'refused' && /fetch timed out/.test(e.detail) && /after the deal was opened: asked again in 60 min/.test(e.detail)), log());
    // the provider asked for a 1 ms retry and predates the preflight: after a deal was opened it still waits the hour
    await new Promise((r) => setTimeout(r, 50));
    await keeper.tick();
    assert.equal(await escrow.read.dealCount(), deals0 + 1n, `no second deal within the hour: ${log()}`);
    assert.ok(events.some((e) => e.kind === 'settled' && /withdrew \d+ owed by the escrow/.test(e.detail)), log());
    assert.equal(await escrow.read.owed([token.address, owner!.account.address]), 0n, 'nothing left owed to the main wallet');
  });

  it('an unlinkable pin whose offer is refused after a preflight yes ties no new wallet within the hour, and at most 2 per provider', async () => {
    const ownerStore = new MemoryBlockstore();
    const ownerNode = await node(ownerStore);
    const prov = await node(new MemoryBlockstore());
    await prov.dial(ownerNode.addresses[0] as string);
    const w = walletsG[2]!;
    const token = await viem.deployContract('MockToken');
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const registry = await viem.deployContract('ProviderRegistry', [token.address, 1n, 0n, escrow.address, 1000]);
    await token.write.mint([owner!.account.address, 10n ** 22n]);
    await token.write.mint([w.account.address, 1_000n]);
    await token.write.approve([registry.address, 1n], { account: w.account });
    await registry.write.register([prov.addresses[0] as string, 2n, 10, '0x5a5a', 1n], { account: w.account });
    // the preflight says yes, then the offer is refused for good (blocks that do not match), with a hostile 1 ms retry
    const service = { dealIds: [], local: prov.local, prepare: async () => ({ root: '00'.repeat(32), segmentCount: 1, bytes: 1 }) };
    await new DealIntake({
      node: prov.libp2p, service: service as never, publicClient: publicClient as never, walletClient: w as never, escrow: escrow.address,
      minPricePerGiBEpoch: 1n, maxStake: 10n, acceptedTokens: [token.address], temporaryRetryMs: 1,
    }).start();
    const put = await ownerNode.drive.putFile(new Uint8Array(randomBytes(20_000)), { name: 'c.bin', policy: 'random' });
    const cids = await blocksOf(ownerNode.local, put.cap);
    const plan = await planErasure(await Promise.all(cids.map(async (c) => (await ownerNode.local.get(c)) as Uint8Array)), 1, 0);
    let state = { next: 0, wallets: [] } as { next: number; wallets: { index: number; address: string; sets: string[]; pending?: string; busy: boolean }[] };
    const pool = new DealWalletPool({
      ownerKey: `0x${randomBytes(32).toString('hex')}` as Hex, publicClient: publicClient as never, main: owner as never, rpcUrl: '',
      transport: custom(ethereum) as never, token: token.address, escrow: escrow.address, state: state as never, save: async (x) => { state = x as never; },
      poolSize: 4, fundingDelay: { minMs: 0, maxMs: 0 }, firstDealDelay: { minMs: 0, maxMs: 0 }, ethTopUp: 10n ** 17n,
    });
    await pool.tick();
    const set: StoredSet = {
      id: 'cap', name: 'c.bin', createdAt: new Date().toISOString(), layout: plan.layout, unlinkable: true,
      allowProviders: [w.account.address.toLowerCase()],
      terms: { epochs: 6n, epochBlocks: 30n, pricePerGiBEpoch: 5n, stake: 3n, challenges: 8, token: token.address },
      deals: plan.placement.map((_, index) => ({ index, dealId: null, provider: null })),
    };
    const events: KeeperEvent[] = [];
    const keeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: escrow.address, registry: registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, dealWallets: pool,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 }, minRetryMs: 1, onEvent: (e) => { events.push(e); },
    });
    const internals = keeper as unknown as { clearRefusals(now?: number): number | null; refusedUntil: Map<string, number> };
    const log = () => events.map((e) => `${e.kind}:${e.detail}`).join(' | ');
    const tied = () => state.wallets.filter((x) => x.sets.includes('cap'));
    const deals0 = await escrow.read.dealCount();
    const blocks0 = ownerStore.size;

    await keeper.tick();
    assert.ok(events.some((e) => e.kind === 'refused' && /after the deal was opened: asked again in 60 min/.test(e.detail)), log());
    for (let i = 0; i < 3; i++) { await new Promise((r) => setTimeout(r, 20)); await keeper.tick(); }
    assert.equal(tied().length, 1, `one wallet within the hour despite the 1 ms retry: ${JSON.stringify(state.wallets)}`);
    assert.equal(await escrow.read.dealCount(), deals0 + 1n, log());

    // the hour over twice: the second wallet is the last this provider may tie to the file within 24 h
    internals.refusedUntil.clear();
    await keeper.tick();
    assert.equal(tied().length, 2, log());
    internals.refusedUntil.clear(); // the hour is over (the cap counts 24 h)
    await keeper.tick();
    assert.equal(tied().length, 2, `capped: ${JSON.stringify(state.wallets)}`);
    assert.equal(await escrow.read.dealCount(), deals0 + 2n, log());
    assert.ok(events.some((e) => e.kind === 'unreplaceable' && /1 refused this file after a yes 2 times/.test(e.detail)), log());
    assert.equal(ownerStore.size, blocks0, 'every refused offer\'s whitened copy was removed');
    // `owner retry` clears the cap as well as the refusals
    assert.notEqual(internals.clearRefusals(), null);
    assert.deepEqual(keeper.memory().walletsSpent, {});

    // the cancelled deals refunded the deal wallets; the main wallet's withdraw leaves those alone
    const owedToDealWallets = await Promise.all(tied().map((x) => escrow.read.owed([token.address, x.address as Hex])));
    assert.ok(owedToDealWallets.some((o) => o > 0n), `deal-wallet refunds stay with the deal wallets: ${owedToDealWallets}`);
    assert.ok(!events.some((e) => e.kind === 'settled' && /withdrew/.test(e.detail) && tied().some((x) => e.detail.includes(x.address))), log());
  });

  // ── the cap never costs an honest provider its turn, a fresh wallet per deal, an accept that landed is kept
  type Market = Awaited<ReturnType<typeof market>>;
  const servicesBy = new Map<string, ProviderService>();
  async function market() {
    const token = await viem.deployContract('MockToken');
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const registry = await viem.deployContract('ProviderRegistry', [token.address, 1n, 0n, escrow.address, 1000]);
    await token.write.mint([owner!.account.address, 10n ** 22n]);
    return { token, escrow, registry };
  }
  async function provider(m: Market, ownerNode: GhostNode, w: (typeof wallets0)[number], price: bigint, o: { refuse?: boolean | 'hard'; onAccepted?: () => void; silent?: boolean; reply?: object; operator?: string; noOffer?: boolean } = {}) {
    const prov = await node(new MemoryBlockstore());
    await prov.dial(ownerNode.addresses[0] as string);
    await m.token.write.mint([w.account.address, 1_000n]);
    await m.token.write.approve([m.registry.address, 1n], { account: w.account });
    await m.registry.write.register([prov.addresses[0] as string, price, 10, '0x5a5a', 1n], { account: w.account });
    const real = new ProviderService({ publicClient: publicClient as never, walletClient: w as never, escrow: m.escrow.address, local: prov.local, network: prov.network, deals: [] });
    const service = o.refuse === 'hard'
      ? { dealIds: [], local: prov.local, prepare: async () => ({ root: '00'.repeat(32), segmentCount: 1, bytes: 1 }) }
      : o.refuse
      ? { dealIds: [], local: prov.local, prepare: async () => { throw new Error('fetch timed out'); } }
      : real;
    servicesBy.set(w.account.address.toLowerCase(), real);
    await new DealIntake({
      node: prov.libp2p, service: service as never, publicClient: publicClient as never, walletClient: w as never, escrow: m.escrow.address,
      minPricePerGiBEpoch: 1n, maxStake: 10n, acceptedTokens: [m.token.address], ...(o.onAccepted ? { onAccepted: o.onAccepted } : {}),
      ...(o.operator ? { operator: o.operator } : {}),
    }).start();
    // answers the preflight, then refuses the offer stream (the protocol is gone): a refused connection
    if (o.noOffer) await prov.libp2p.unhandle(DEAL_OFFER_PROTOCOL);
    if (o.reply) {
      // answers every offer with this reply
      await prov.libp2p.unhandle(DEAL_OFFER_PROTOCOL);
      await prov.libp2p.handle(DEAL_OFFER_PROTOCOL, (stream) => {
        void (async () => {
          const lp = lpStream(stream);
          await lp.read();
          await lp.write(new TextEncoder().encode(JSON.stringify(o.reply)));
          await stream.close();
        })().catch((err: unknown) => { console.error('reply handler', err); });
      });
    }
    if (o.silent) {
      // takes the offer stream and closes it without a word
      await prov.libp2p.unhandle(DEAL_OFFER_PROTOCOL);
      await prov.libp2p.handle(DEAL_OFFER_PROTOCOL, (stream) => { void stream.close(); });
    }
    return w.account.address.toLowerCase();
  }
  async function unlinkablePin(m: Market, ownerNode: GhostNode, id: string, allow: string[], poolSize = 4) {
    const put = await ownerNode.drive.putFile(new Uint8Array(randomBytes(20_000)), { name: `${id}.bin`, policy: 'random' });
    const cids = await blocksOf(ownerNode.local, put.cap);
    const plan = await planErasure(await Promise.all(cids.map(async (c) => (await ownerNode.local.get(c)) as Uint8Array)), 1, 0);
    const box = { state: { next: 0, wallets: [] } as { next: number; wallets: { index: number; address: string; sets: string[]; deal?: string; busy: boolean }[] } };
    const pool = new DealWalletPool({
      ownerKey: `0x${randomBytes(32).toString('hex')}` as Hex, publicClient: publicClient as never, main: owner as never, rpcUrl: '',
      transport: custom(ethereum) as never, token: m.token.address, escrow: m.escrow.address, state: box.state as never, save: async (x) => { box.state = x as never; },
      poolSize, fundingDelay: { minMs: 0, maxMs: 0 }, firstDealDelay: { minMs: 0, maxMs: 0 }, ethTopUp: 10n ** 17n,
    });
    await pool.tick();
    const set: StoredSet = {
      id, name: `${id}.bin`, createdAt: new Date().toISOString(), layout: plan.layout, unlinkable: true, allowProviders: allow,
      terms: { epochs: 6n, epochBlocks: 30n, pricePerGiBEpoch: 5n, stake: 3n, challenges: 8, token: m.token.address },
      deals: plan.placement.map((_, index) => ({ index, dealId: null, provider: null })),
    };
    return { set, pool, box };
  }

  it('capped providers ranked first are left out of the pool: the shard goes to an honest one in the same pass', async () => {
    const m = await market();
    const ownerNode = await node(new MemoryBlockstore());
    const capped = await Promise.all(walletsH.slice(0, 3).map((w) => provider(m, ownerNode, w, 1n, { refuse: true }))); // cheapest: ranked first
    const honest = await provider(m, ownerNode, walletsH[3]!, 2n);
    const { set, pool } = await unlinkablePin(m, ownerNode, 'capfirst', [...capped, honest]);
    const events: KeeperEvent[] = [];
    // the cap a previous run reached and saved (owner.json keeperMemory)
    const keeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: m.escrow.address, registry: m.registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, dealWallets: pool,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 }, onEvent: (e) => { events.push(e); },
      memory: { refusedUntil: {}, walletsSpent: Object.fromEntries(capped.map((a) => [`capfirst|${a}`, [Date.now(), Date.now()]])) },
    });
    const log = () => events.map((e) => `${e.kind}:${e.detail}`).join(' | ');
    await keeper.tick();
    assert.equal(keeper.stats.placed, 1, log());
    assert.equal(set.deals[0]!.provider?.address.toLowerCase(), honest, log());
    assert.ok(!events.some((e) => e.kind === 'offered' && capped.includes(e.detail.toLowerCase())), `no capped provider offered: ${log()}`);
  });

  it('within one pass, after a refusal following createDeal, the next provider is paid by a new deal wallet', async () => {
    const m = await market();
    const ownerNode = await node(new MemoryBlockstore());
    const a = await provider(m, ownerNode, walletsH[4]!, 1n, { refuse: true });
    const b = await provider(m, ownerNode, walletsH[5]!, 1n, { refuse: true });
    const { set, pool, box } = await unlinkablePin(m, ownerNode, 'twowallets', [a, b]);
    const events: KeeperEvent[] = [];
    const keeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: m.escrow.address, registry: m.registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, dealWallets: pool,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 }, onEvent: (e) => { events.push(e); },
    });
    const log = () => events.map((e) => `${e.kind}:${e.detail}`).join(' | ');
    const deals0 = await m.escrow.read.dealCount();
    await keeper.tick();
    const deals1 = await m.escrow.read.dealCount();
    assert.equal(deals1 - deals0, 2n, log());
    const payers = await Promise.all([deals0 + 1n, deals0 + 2n].map(async (id) => (await m.escrow.read.deals([id]))[0].toLowerCase()));
    assert.notEqual(payers[0], payers[1], `two deals of one file, two wallets: ${payers.join(' ')}`);
    assert.ok(payers.every((p) => box.state.wallets.some((w) => w.address.toLowerCase() === p && w.sets.includes('twowallets'))), JSON.stringify(box.state.wallets));
    assert.ok(box.state.wallets.every((w) => !w.busy), 'both refused wallets are free for other files');
  });

  it('an offer the provider accepted on chain but answered no to is adopted, not cancelled and paid again', async () => {
    const m = await market();
    const ownerNode = await node(new MemoryBlockstore());
    // the accept lands, then the provider's own bookkeeping fails: the owner hears no
    const p = await provider(m, ownerNode, walletsH[6]!, 1n, { onAccepted: () => { throw new Error('reply lost'); } });
    const { set, pool, box } = await unlinkablePin(m, ownerNode, 'adopt', [p]);
    const events: KeeperEvent[] = [];
    const keeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: m.escrow.address, registry: m.registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, dealWallets: pool,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 }, onEvent: (e) => { events.push(e); },
    });
    const log = () => events.map((e) => `${e.kind}:${e.detail}`).join(' | ');
    const deals0 = await m.escrow.read.dealCount();
    await keeper.tick();
    await keeper.tick();
    assert.equal(await m.escrow.read.dealCount(), deals0 + 1n, `one deal only: ${log()}`);
    assert.equal(keeper.stats.placed, 1, log());
    assert.equal(keeper.stats.refused, 0, log());
    assert.ok(events.some((e) => /deal adopted/.test(e.detail)), log());
    assert.equal((await m.escrow.read.deals([deals0 + 1n]))[13], 1, 'Active, not cancelled');
    assert.equal(set.deals[0]!.dealId, deals0 + 1n);
    assert.ok(box.state.wallets.some((w) => w.deal === String(deals0 + 1n)), 'the deal wallet stays bound to the adopted deal');
  });

  // ──
  it('a provider that takes the offer stream and says nothing counts toward the wallet cap; a temporary no does not', async () => {
    const m = await market();
    const ownerNode = await node(new MemoryBlockstore());
    const silent = await provider(m, ownerNode, walletsI0!, 1n, { silent: true });
    const { set, pool } = await unlinkablePin(m, ownerNode, 'silent', [silent]);
    const keeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: m.escrow.address, registry: m.registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, dealWallets: pool,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 },
    });
    await keeper.tick();
    assert.deepEqual(Object.keys(keeper.memory().walletsSpent), [`silent|${silent}`]);

    // the 'twowallets' providers above refused with a temporary no (fetch timed out): nothing was counted for them
    const m2 = await market();
    const ownerNode2 = await node(new MemoryBlockstore());
    const temp = await provider(m2, ownerNode2, walletsI1!, 1n, { refuse: true });
    const pin2 = await unlinkablePin(m2, ownerNode2, 'temp', [temp]);
    const keeper2 = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: m2.escrow.address, registry: m2.registry.address,
      node: ownerNode2.libp2p, network: ownerNode2.network, sets: [pin2.set], allowSameSubnet: true, dealWallets: pin2.pool,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 },
    });
    await keeper2.tick();
    assert.equal(keeper2.stats.refused, 1);
    assert.deepEqual(keeper2.memory().walletsSpent, {});
  });

  it('a cancel that reverts because the accept landed first (WrongStatus) is read again and the deal adopted', async () => {
    const m = await market();
    const ownerNode = await node(new MemoryBlockstore());
    const p = await provider(m, ownerNode, walletsI2!, 1n, { onAccepted: () => { throw new Error('reply lost'); } });
    const { set, pool, box } = await unlinkablePin(m, ownerNode, 'wrongstatus', [p]);
    const deals0 = await m.escrow.read.dealCount();
    // the keeper's first read of the new deal still sees it Open (the accept's block not seen yet): it sends the cancel
    let lied = false;
    const lagging = new Proxy(publicClient, {
      get(t, k) {
        if (k !== 'readContract') return (t as never)[k];
        return async (args: { functionName: string; args?: readonly unknown[] }) => {
          const r = await (t.readContract as (a: unknown) => Promise<unknown>)(args);
          if (!lied && args.functionName === 'deals' && (args.args?.[0] as bigint) > deals0) { lied = true; const d = [...(r as unknown[])]; d[13] = 0; return d; }
          return r;
        };
      },
    });
    const events: KeeperEvent[] = [];
    const keeper = new ShardKeeper({
      publicClient: lagging as never, walletClient: owner as never, escrow: m.escrow.address, registry: m.registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, dealWallets: pool,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 }, onEvent: (e) => { events.push(e); },
    });
    const log = () => events.map((e) => `${e.kind}:${e.detail}`).join(' | ');
    await keeper.tick();
    assert.ok(lied, 'the lagging read was used');
    assert.equal(await m.escrow.read.dealCount(), deals0 + 1n, log());
    assert.equal((await m.escrow.read.deals([deals0 + 1n]))[13], 1, `Active, adopted: ${log()}`);
    assert.equal(set.deals[0]!.dealId, deals0 + 1n, log());
    assert.equal(keeper.stats.refused, 0, log());
    assert.ok(box.state.wallets.some((w) => w.deal === String(deals0 + 1n)), 'wallet bound to the adopted deal');
  });

  it('a cancel that fails on an RPC error keeps the deal wallet bound and is sent again on the next pass', async () => {
    const m = await market();
    const ownerNode = await node(new MemoryBlockstore());
    const p = await provider(m, ownerNode, walletsH[0]!, 1n, { refuse: 'hard' });
    const { set, pool, box } = await unlinkablePin(m, ownerNode, 'cancelretry', [p]);
    // the deal wallet's first two cancelDeals time out at the RPC
    let failed = false;
    let cancelFailures = 0;
    const wrap = <C extends object>(client: C): C => new Proxy(client, {
      get(c, key) {
        if (key !== 'writeContract') return (c as never)[key];
        return async (args: { functionName: string }) => {
          if (args.functionName === 'cancelDeal' && cancelFailures < 2) { cancelFailures++; failed = true; throw new Error('The request took too long to respond.'); }
          return ((c as { writeContract: (x: unknown) => Promise<unknown> }).writeContract)(args);
        };
      },
    });
    const flaky = new Proxy(pool, {
      get(t, k) {
        if (k === 'client') return (i: number) => wrap(t.client(i));
        if (k !== 'take') { const v = (t as never)[k]; return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v; }
        return async (...a: [string, bigint]) => {
          const got = await t.take(...a);
          return got ? { ...got, client: wrap(got.client) } : got;
        };
      },
    });
    const events: KeeperEvent[] = [];
    const keeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: m.escrow.address, registry: m.registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, dealWallets: flaky,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 }, onEvent: (e) => { events.push(e); },
    });
    const log = () => events.map((e) => `${e.kind}:${e.detail}`).join(' | ');
    const deals0 = await m.escrow.read.dealCount();
    await keeper.tick();
    const id = deals0 + 1n;
    assert.ok(failed, log());
    assert.equal((await m.escrow.read.deals([id]))[13], 0, 'still Open on chain');
    const w = box.state.wallets.find((x) => x.deal === String(id));
    assert.ok(w && w.busy, `the wallet stays bound to the Open deal: ${JSON.stringify(box.state.wallets)}`);
    assert.equal(keeper.memory().pendingCancels?.length, 1, 'saved with the refusal memory');
    // the second pass: the cancel fails again, and nothing else is offered for the shard while its deal is Open
    await keeper.tick();
    assert.equal(await m.escrow.read.dealCount(), deals0 + 1n, `no other offer while a refused deal is Open: ${log()}`);
    assert.ok(events.some((e) => e.kind === 'waiting' && /still open on chain/.test(e.detail)), log());
    await keeper.tick();
    assert.notEqual((await m.escrow.read.deals([id]))[13], 0, `cancelled on the next pass: ${log()}`);
    assert.ok(box.state.wallets.every((x) => !x.busy), `freed once cancelled: ${JSON.stringify(box.state.wallets)}`);
    assert.ok(events.some((e) => /cancelled on a later pass/.test(e.detail)), log());
    assert.equal(await m.escrow.read.dealCount(), deals0 + 1n, 'no second deal');
  });

  // ──
  it('a pending cancel that turned Active on a replacement shard (unique replicas) is adopted with its copy; no second deal', async () => {
    const m = await market();
    const ownerNode = await node(new MemoryBlockstore());
    const p = await provider(m, ownerNode, walletsH[1]!, 1n, { onAccepted: () => { throw new Error('reply lost'); } });
    const pin = await unlinkablePin(m, ownerNode, 'repl', [p]);
    const setKey = new Uint8Array(randomBytes(32));
    const set: StoredSet = { ...pin.set, uniqueReplicas: 1, deals: [{ index: 0, dealId: 999_999n, provider: null }] }; // its old deal failed
    const deals0 = await m.escrow.read.dealCount();
    let lied = false;
    const lagging = new Proxy(publicClient, {
      get(t, k) {
        if (k !== 'readContract') return (t as never)[k];
        return async (args: { functionName: string; args?: readonly unknown[] }) => {
          const id = args.args?.[0] as bigint | undefined;
          const r = await (t.readContract as (a: unknown) => Promise<unknown>)(args);
          if (args.functionName === 'deals' && id === 999_999n) { const d = [...(r as unknown[])]; d[1] = p; d[13] = 2; return d; } // Failed
          if (!lied && args.functionName === 'deals' && id !== undefined && id > deals0 && id < 999_999n) { lied = true; const d = [...(r as unknown[])]; d[13] = 0; return d; }
          return r;
        };
      },
    });
    let cancelFailed = false;
    const flaky = new Proxy(pin.pool, {
      get(t, k) {
        if (k !== 'take') { const v = (t as never)[k]; return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v; }
        return async (...a: [string, bigint]) => {
          const got = await t.take(...a);
          if (!got) return got;
          return { ...got, client: new Proxy(got.client, { get(c, key) {
            if (key !== 'writeContract') return (c as never)[key];
            return async (x: { functionName: string }) => {
              if (x.functionName === 'cancelDeal' && !cancelFailed) { cancelFailed = true; throw new Error('fetch failed'); }
              return (c.writeContract as (y: unknown) => Promise<unknown>)(x);
            };
          } }) };
        };
      },
    });
    const events: KeeperEvent[] = [];
    const keeper = new ShardKeeper({
      publicClient: lagging as never, walletClient: owner as never, escrow: m.escrow.address, registry: m.registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, dealWallets: flaky, replicaKey: () => setKey,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 }, onEvent: (e) => { events.push(e); },
    });
    const log = () => events.map((e) => `${e.kind}:${e.detail}`).join(' | ');
    await keeper.tick(); // the old deal is Failed: replaced; the accept lands, the reply is lost, the read lags, the cancel fails
    assert.ok(lied && cancelFailed, log());
    const id = deals0 + 1n;
    assert.equal((await m.escrow.read.deals([id]))[13], 1, `the provider's accept landed: ${log()}`);
    const nonce = keeper.memory().pendingCancels?.[0]?.replicaNonce;
    assert.ok(nonce, `the replica nonce is kept with the pending cancel: ${JSON.stringify(keeper.memory())}`);
    await keeper.tick();
    assert.equal(set.deals[0]!.dealId, id, log());
    assert.equal(set.deals[0]!.replica?.nonce, nonce, 'adopted with its whitened copy');
    assert.equal(set.deals[0]!.provider?.address.toLowerCase(), p);
    assert.ok(events.some((e) => e.kind === 'adopted' && /in place of 999999/.test(e.detail)), log());
    assert.equal(await m.escrow.read.dealCount(), deals0 + 1n, `no second deal: ${log()}`);
    assert.equal(keeper.memory().pendingCancels, undefined);
  });

  it('a hard refusal that names a retry without a known reason counts toward the wallet cap', async () => {
    const m = await market();
    const ownerNode = await node(new MemoryBlockstore());
    // a provider that answers every offer "no, ask again in 1 ms" with no reason code
    const p = await provider(m, ownerNode, walletsH[2]!, 1n, { reply: { accepted: false, reason: 'busy', retryAfterMs: 1 } });
    const { set, pool } = await unlinkablePin(m, ownerNode, 'hostile', [p]);
    const events: KeeperEvent[] = [];
    const keeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: m.escrow.address, registry: m.registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [set], allowSameSubnet: true, dealWallets: pool,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 }, minRetryMs: 1, onEvent: (e) => { events.push(e); },
    });
    await keeper.tick();
    assert.equal(keeper.stats.refused, 1);
    assert.ok(events.some((e) => e.kind === 'refused' && /^busy /.test(e.detail)), events.map((e) => `${e.kind}:${e.detail}`).join(' | '));
    assert.deepEqual(Object.keys(keeper.memory().walletsSpent), [`hostile|${p}`], 'counted: the retry hint has no temporary code');
    const until = keeper.memory().refusedUntil[p]!;
    assert.ok(until - Date.now() > 50 * 60_000, 'and it waits the hour, not 1 ms');
  });

  // ── late accepts beside a live deal, over a failed one, after a failed read, after a crash
  async function twoDeals(id: string) {
    const m = await market();
    const ownerNode = await node(new MemoryBlockstore());
    const a = await provider(m, ownerNode, walletsH[3]!, 1n);
    const b = await provider(m, ownerNode, walletsH[4]!, 1n);
    const pin = await unlinkablePin(m, ownerNode, id, [a], 6);
    // the same file kept a second time, on b, by another keeper: its deal is the one that "accepted late"
    const other: StoredSet = { ...pin.set, id: `${id}-late`, allowProviders: [b], deals: pin.set.deals.map((d) => ({ ...d })) };
    const k0 = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: m.escrow.address, registry: m.registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [pin.set, other], allowSameSubnet: true, dealWallets: pin.pool,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 },
    });
    await k0.tick();
    await k0.tick();
    assert.ok(pin.set.deals[0]!.dealId !== null && other.deals[0]!.dealId !== null, 'both placed');
    const late = other.deals[0]!;
    const pending = { dealId: String(late.dealId), setId: id, index: 0, provider: b, wallet: late.wallet! };
    const into = async (dealId: bigint, e: bigint) => {
      const start = await m.escrow.read.epochStart([dealId, e]);
      const now = await publicClient.getBlockNumber();
      if (now <= start) await networkHelpers.mine(Number(start - now) + 1);
    };
    const keeperWith = (memory: object, pc: unknown = publicClient, events: KeeperEvent[] = []) => new ShardKeeper({
      publicClient: pc as never, walletClient: owner as never, escrow: m.escrow.address, registry: m.registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [pin.set], allowSameSubnet: true, dealWallets: pin.pool,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 }, memory: memory as never, onEvent: (e) => { events.push(e); },
    });
    return { m, a, b, pin, late, pending, into, keeperWith };
  }

  it('a late accept beside a live deal is kept as an extra deal: settled each epoch, slashed on failure, wallet freed at the end', async () => {
    const { m, a, b, pin, late, pending, into, keeperWith } = await twoDeals('extra');
    const live = pin.set.deals[0]!.dealId!;
    // the first pass cannot read the shard's own deal: no decision
    let failOnce = true;
    const flakyRead = new Proxy(publicClient, {
      get(t, k) {
        if (k !== 'readContract') return (t as never)[k];
        return async (args: { functionName: string; args?: readonly unknown[] }) => {
          if (failOnce && args.functionName === 'deals' && args.args?.[0] === live) { failOnce = false; throw new Error('rpc down'); }
          return (t.readContract as (x: unknown) => Promise<unknown>)(args);
        };
      },
    });
    const events: KeeperEvent[] = [];
    const keeper = keeperWith({ refusedUntil: {}, walletsSpent: {}, pendingCancels: [pending] }, flakyRead, events);
    const log = () => events.map((e) => `${e.kind}:${e.detail}`).join(' | ');
    const deals0 = await m.escrow.read.dealCount();
    await keeper.tick();
    assert.equal(keeper.memory().pendingCancels?.length, 1, `no decision on a failed read: ${log()}`);
    assert.equal(keeper.memory().extraDeals, undefined);
    await keeper.tick();
    assert.equal(keeper.memory().pendingCancels, undefined, log());
    assert.equal(keeper.memory().extraDeals?.[0]?.dealId, String(late.dealId), log());
    assert.equal(pin.set.deals[0]!.dealId, live, 'the shard keeps its own deal');
    // two epochs proved by both: the extra deal is settled like a shard's
    for (const e of [0n, 1n]) { await into(late.dealId!, e); await servicesBy.get(a)!.tick(); await servicesBy.get(b)!.tick(); }
    await into(late.dealId!, 2n);
    await keeper.tick();
    assert.ok((await m.escrow.read.deals([late.dealId!]))[10] >= 1n, `settled: ${log()}`);
    // b stops proving: the extra deal fails, b is slashed, its deal wallet is freed
    for (const e of [2n, 3n, 4n]) { await into(late.dealId!, e); await servicesBy.get(a)!.tick(); }
    await into(late.dealId!, 5n);
    for (let i = 0; i < 3 && keeper.memory().extraDeals; i++) await keeper.tick();
    assert.equal((await m.escrow.read.deals([late.dealId!]))[13], 2, `Failed: ${log()}`);
    assert.equal(await m.registry.read.slashedDeal([late.dealId!]), true, log());
    assert.equal(keeper.memory().extraDeals, undefined, log());
    assert.ok(!pin.box.state.wallets.find((w) => w.index === late.wallet)!.busy, 'its wallet is free');
    assert.equal(await m.escrow.read.dealCount(), deals0, 'no deal opened');
  });

  it('a late accept over a failed deal: the failed one is slashed and its wallet freed, the late one adopted; a replay changes nothing', async () => {
    const { m, pin, late, pending, into, keeperWith } = await twoDeals('over');
    const old = pin.set.deals[0]!;
    const oldId = old.dealId!;
    const oldWallet = old.wallet!;
    // a stops proving; the deal is settled (anyone may) and fails, before this keeper has looked at it
    await into(oldId, 3n);
    await m.escrow.write.settle([oldId, 16n]);
    assert.equal((await m.escrow.read.deals([oldId]))[13], 2);
    const events: KeeperEvent[] = [];
    const keeper = keeperWith({ refusedUntil: {}, walletsSpent: {}, pendingCancels: [pending] }, publicClient, events);
    const log = () => events.map((e) => `${e.kind}:${e.detail}`).join(' | ');
    const deals0 = await m.escrow.read.dealCount();
    await keeper.tick();
    assert.equal(pin.set.deals[0]!.dealId, late.dealId, log());
    assert.equal(await m.registry.read.slashedDeal([oldId]), true, `the failed deal's provider slashed: ${log()}`);
    assert.ok(!pin.box.state.wallets.find((w) => w.index === oldWallet)!.busy, 'the failed deal\'s wallet is free');
    assert.equal(await m.escrow.read.dealCount(), deals0, 'no deal opened');
    // a crash after the adoption was written but before the entry was dropped: replayed, nothing happens twice
    const again = keeperWith({ refusedUntil: {}, walletsSpent: {}, pendingCancels: [pending] });
    await again.tick();
    assert.equal(again.memory().pendingCancels, undefined);
    assert.equal(again.memory().extraDeals, undefined, 'not mistaken for an extra deal');
    assert.equal(pin.set.deals[0]!.dealId, late.dealId);
    assert.equal(await m.escrow.read.dealCount(), deals0);
  });

  it('a gas no right after a preflight yes is counted as hard; any refusal counts toward a total of 3 wallets', async () => {
    const m = await market();
    const ownerNode = await node(new MemoryBlockstore());
    const liar = await provider(m, ownerNode, walletsH[5]!, 1n, { reply: { accepted: false, reason: 'not enough gas', retryAfterMs: 600_000, code: 'gas' } });
    const pin = await unlinkablePin(m, ownerNode, 'gaslie', [liar]);
    const keeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: m.escrow.address, registry: m.registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [pin.set], allowSameSubnet: true, dealWallets: pin.pool,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 },
    });
    await keeper.tick();
    assert.deepEqual(Object.keys(keeper.memory().walletsSpent), [`gaslie|${liar}`], 'the preflight had just checked gas');

    // an honest temporary no (fetch) does not count as hard, but the third wallet tied caps the provider all the same
    const m2 = await market();
    const ownerNode2 = await node(new MemoryBlockstore());
    const slow = await provider(m2, ownerNode2, walletsH[6]!, 1n, { refuse: true });
    const pin2 = await unlinkablePin(m2, ownerNode2, 'total', [slow], 5);
    const k2 = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: m2.escrow.address, registry: m2.registry.address,
      node: ownerNode2.libp2p, network: ownerNode2.network, sets: [pin2.set], allowSameSubnet: true, dealWallets: pin2.pool,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 },
    });
    const cooled = k2 as unknown as { refusedUntil: Map<string, number> };
    const deals0 = await m2.escrow.read.dealCount();
    for (let i = 0; i < 5; i++) { await k2.tick(); cooled.refusedUntil.clear(); }
    assert.equal(await m2.escrow.read.dealCount(), deals0 + 3n, 'three wallets, then capped');
    assert.deepEqual(k2.memory().walletsSpent, {}, 'none of them hard');
    assert.equal(k2.memory().walletsTied?.[`total|${slow}`]?.length, 3);
  });

  it('a shard being retired takes the late accept as its replacement; the retired deal runs on as an extra deal (no third deal)', async () => {
    const { m, pin, late, pending, keeperWith } = await twoDeals('retire');
    const old = pin.set.deals[0]!.dealId!;
    const events: KeeperEvent[] = [];
    const keeper = keeperWith({ refusedUntil: {}, walletsSpent: {}, pendingCancels: [pending] }, publicClient, events);
    assert.ok(keeper.retire(pin.set, 0), 'retiring');
    const deals0 = await m.escrow.read.dealCount();
    await keeper.tick();
    const log = () => events.map((e) => `${e.kind}:${e.detail}`).join(' | ');
    assert.equal(pin.set.deals[0]!.dealId, late.dealId, log());
    assert.equal(keeper.memory().extraDeals?.[0]?.dealId, String(old), `the retired deal is kept to its end: ${log()}`);
    assert.equal(await m.escrow.read.dealCount(), deals0, `no third deal: ${log()}`);
  });

  it('a retire that could not place a replacement keeps its intent across passes of one keeper, and lands once a provider is free', async () => {
    const { m, b, pin, keeperWith } = await twoDeals('retire-keep');
    const shard = pin.set.deals[0]!;
    const old = shard.dealId!;
    const events: KeeperEvent[] = [];
    const log = () => events.map((e) => `${e.kind}:${e.detail}`).join(' | ');
    const retiring = () => (keeper as unknown as { retiring: Map<unknown, bigint> }).retiring;
    // pass 1: the only allowed provider already holds the shard, so replace() places nothing
    const keeper = keeperWith({ refusedUntil: {}, walletsSpent: {} }, publicClient, events);
    assert.ok(keeper.retire(pin.set, 0), 'retiring');
    await keeper.tick();
    assert.equal(shard.dealId, old, `nothing replaced it: ${log()}`);
    assert.equal(retiring().get(shard), old, `the intent is kept, keyed by the deal it retires: ${log()}`);
    // pass 2, same keeper, no new retire(): a second provider is allowed now and takes the replacement
    (pin.set as { allowProviders?: string[] }).allowProviders = [...(pin.set.allowProviders ?? []), b];
    const deals0 = await m.escrow.read.dealCount();
    await keeper.tick();
    assert.notEqual(shard.dealId, old, `replaced on a later pass: ${log()}`);
    assert.equal(shard.provider!.address.toLowerCase(), b, log());
    assert.equal(keeper.memory().extraDeals?.[0]?.dealId, String(old), `the retired deal runs to its end: ${log()}`);
    assert.equal(retiring().has(shard), false, 'the intent is dropped once the shard has a new deal');
    assert.equal(await m.escrow.read.dealCount(), deals0 + 1n, log());
    // pass 3: the new deal is kept, not retired again
    const now = shard.dealId;
    await keeper.tick();
    assert.equal(shard.dealId, now, log());
    assert.equal(await m.escrow.read.dealCount(), deals0 + 1n, `no further deal: ${log()}`);
  });

  it('a production pin never picks a test provider (operator ghostdrive-test), on placement or on repair; a pin that allows it by address does', async () => {
    const m = await market();
    const ownerNode = await node(new MemoryBlockstore());
    const test = await provider(m, ownerNode, walletsH[0]!, 1n, { operator: 'ghostdrive-test' });
    const pin = await unlinkablePin(m, ownerNode, 'prod-cold', [], 4);
    delete (pin.set as { allowProviders?: string[] }).allowProviders; // a production pin: any listed provider
    const events: KeeperEvent[] = [];
    const log = () => events.map((e) => `${e.kind}:${e.detail}`).join(' | ');
    const keeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: m.escrow.address, registry: m.registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [pin.set], allowSameSubnet: true, dealWallets: pin.pool,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 }, onEvent: (e) => { events.push(e); },
    });
    const offeredTest = () => events.some((e) => e.kind === 'offered' && e.detail.toLowerCase() === test);
    // only the test provider is listed: nothing is placed, no deal opened
    await keeper.tick();
    await keeper.tick();
    assert.equal(await m.escrow.read.dealCount(), 0n, log());
    assert.ok(!offeredTest(), log());
    assert.ok(events.some((e) => e.kind === 'unreplaceable' && /excluded operator \(ghostdrive-test\)/.test(e.detail)), log());
    // a production provider joins: the pin is placed there
    const prod = await provider(m, ownerNode, walletsH[1]!, 2n, { operator: 'alice' });
    await keeper.tick();
    assert.equal(pin.set.deals[0]!.provider?.address.toLowerCase(), prod, log());
    // the copy must move (a cold repair of a provider whose reads fail): the test provider is the only other one listed
    const placed = pin.set.deals[0]!.dealId;
    assert.ok(keeper.retire(pin.set, 0));
    for (let i = 0; i < 3; i++) await keeper.tick();
    assert.equal(pin.set.deals[0]!.dealId, placed, `not moved to a test provider: ${log()}`);
    assert.ok(!offeredTest(), log());
    // the test owner's pin names the test provider by address: it is used
    const testPin = await unlinkablePin(m, ownerNode, 'test-owner', [test], 2);
    const k2 = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: m.escrow.address, registry: m.registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [testPin.set], allowSameSubnet: true, dealWallets: testPin.pool,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 }, onEvent: (e) => { events.push(e); },
    });
    await k2.tick();
    assert.equal(testPin.set.deals[0]!.provider?.address.toLowerCase(), test, log());
  });

  it('a refused connection right after a preflight yes ties the deal wallet (counts toward the cap), without spending it', async () => {
    const m = await market();
    const ownerNode = await node(new MemoryBlockstore());
    await provider(m, ownerNode, walletsH[2]!, 1n, { noOffer: true });
    const pin = await unlinkablePin(m, ownerNode, 'dial-after-yes', [], 3);
    delete (pin.set as { allowProviders?: string[] }).allowProviders;
    const events: KeeperEvent[] = [];
    const keeper = new ShardKeeper({
      publicClient: publicClient as never, walletClient: owner as never, escrow: m.escrow.address, registry: m.registry.address,
      node: ownerNode.libp2p, network: ownerNode.network, sets: [pin.set], allowSameSubnet: true, dealWallets: pin.pool,
      spread: { minMs: 0, maxMs: 0 }, repairSpread: { minMs: 0, maxMs: 0 }, onEvent: (e) => { events.push(e); },
    });
    await keeper.tick();
    const log = () => events.map((e) => `${e.kind}:${e.detail}`).join(' | ');
    assert.ok(events.some((e) => e.kind === 'offered'), log());
    const mem = keeper.memory();
    assert.equal(Object.values(mem.walletsTied ?? {}).flat().length, 1, `tied: ${log()}`);
    assert.equal(Object.values(mem.walletsSpent ?? {}).flat().length, 0, `not spent: ${log()}`);
  });
});
