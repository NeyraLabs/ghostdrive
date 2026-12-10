import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryBlockstore, PIN_TIERS } from '@ghostdrive/protocol';
import { GhostNode } from '../host.js';
import { adoptNewSets, readOwnerConfig, writeOwnerConfig } from '../owner.js';
import { PinRequestError, createPin as createPinOn, listPins, quoteForCap as quoteOn, repairAllowsSameSubnet, testEpochSeconds, unpin } from '../pins.js';
import { clearTokenMetaCache, type TokenReader } from '../tokenMeta.js';

const nodes: GhostNode[] = [];
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(nodes.map((n) => n.stop()));
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

/** A chain that answers decimals() and symbol() for the payment token, as the owner's RPC would. */
const chainToken = (decimals: number, symbol: string): TokenReader => ({
  readContract: (async (args: { functionName: string }) => (args.functionName === 'decimals' ? decimals : symbol)) as never,
});
let token = chainToken(18, 'tDRIVE');
const quoteForCap = (...a: Parameters<typeof quoteOn>) => quoteOn(a[0], a[1], a[2], a[3] ?? token);
const createPin = (...a: Parameters<typeof createPinOn>) => createPinOn(a[0], a[1], a[2], a[3] ?? token);
beforeEach(() => { clearTokenMetaCache(); token = chainToken(18, 'tDRIVE'); });

const HOT = ['0x32e76cf56a0b42876aad04d5121740806f820220', '0xdc113bff82f04021b615a5d4503dc171f5fdc0b9', '0xe79e8668265c2a4814b0c5430bbffdde006e2c77'];

async function setup(opts: { hot?: string[] } = {}) {
  const node = await GhostNode.create({
    listen: ['/ip4/127.0.0.1/tcp/0'], identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)),
    blocks: new MemoryBlockstore(), fetchTimeoutMs: 500,
  });
  nodes.push(node);
  const dir = await mkdtemp(join(tmpdir(), 'gd-pins-'));
  dirs.push(dir);
  await writeOwnerConfig(dir, {
    rpcUrl: 'http://127.0.0.1:8545', escrow: `0x${'1'.repeat(40)}`, registry: `0x${'2'.repeat(40)}`, token: `0x${'3'.repeat(40)}`,
    ...(opts.hot ? { hotProviders: opts.hot } : {}), sets: [],
  });
  const put = await node.drive.putFile(new Uint8Array(randomBytes(600_000)), { name: 'report.pdf', policy: 'random' });
  const store = { get: (c: string) => node.local.get(c), put: (c: string, b: Uint8Array) => node.local.put(c, b) };
  return { dir, store, cap: put.capString };
}

describe('pins', () => {
  it('quotes a cold pin from the file actually on this node, then pins it with the cold layout and terms', async () => {
    const { dir, store, cap } = await setup();
    const q = await quoteForCap(dir, store, { cap, tier: 'cold', months: 12 });
    expect(q.tokenUsd).toBe(0.01);
    expect(q.epochSeconds).toBe(PIN_TIERS.cold.epochSeconds);
    expect(q.shards).toBe(q.k + q.m);
    const made = await createPin(dir, store, { cap, tier: 'cold', months: 12, name: 'report.pdf' });
    expect(made.already).toBe(false);
    const [pin] = await listPins(dir);
    expect(pin).toMatchObject({ id: made.id, name: 'report.pdf', tier: 'cold', placed: 0, paused: false, k: q.k, m: q.m });
    const cfg = await readOwnerConfig(dir);
    expect(cfg!.sets[0]!.terms.pricePerGiBEpoch).toBe(q.pricePerGiBEpoch);
    expect(cfg!.sets[0]!.terms.epochBlocks).toBe(43_200n);
    expect(cfg!.sets[0]!.allowProviders).toBeUndefined();
    expect((await createPin(dir, store, { cap, tier: 'cold', months: 12, name: 'again' })).already).toBe(true);
  }, 30_000);

  it('hot keeps three copies and only on the pinned SSD list; without three listed SSD providers it refuses', async () => {
    const none = await setup();
    await expect(quoteForCap(none.dir, none.store, { cap: none.cap, tier: 'hot', months: 1 })).rejects.toBeInstanceOf(PinRequestError);
    const { dir, store, cap } = await setup({ hot: HOT });
    const made = await createPin(dir, store, { cap, tier: 'hot', months: 1, name: 'model-notes' });
    const cfg = await readOwnerConfig(dir);
    const set = cfg!.sets.find((s) => s.id === made.id)!;
    expect(set.layout.k).toBe(1);
    expect(set.layout.m).toBe(2);
    expect(set.allowProviders).toEqual(HOT);
    expect(set.terms.epochBlocks).toBe(BigInt(PIN_TIERS.hot.epochSeconds));
    expect(set.terms.challenges).toBe(PIN_TIERS.hot.challenges);
    // every deal of a hot pin stores its own whitened copy (protocol replicas.ts)
    expect(set.uniqueReplicas).toBe(1);
  }, 30_000);

  it('unique replicas: on by default for hot, asked for on cold, and a re-pin of the other kind is a new set', async () => {
    const { dir, store, cap } = await setup({ hot: HOT });
    const cold = await createPin(dir, store, { cap, tier: 'cold', months: 1, name: 'c' });
    const coldUnique = await createPin(dir, store, { cap, tier: 'cold', months: 1, name: 'c2', uniqueReplicas: true });
    const hotPlain = await createPin(dir, store, { cap, tier: 'hot', months: 1, name: 'h', uniqueReplicas: false });
    const hot = await createPin(dir, store, { cap, tier: 'hot', months: 1, name: 'h2' });
    expect(new Set([cold.id, coldUnique.id, hotPlain.id, hot.id]).size).toBe(4);
    const sets = (await readOwnerConfig(dir))!.sets;
    const kind = (id: string) => sets.find((s) => s.id === id)!.uniqueReplicas;
    expect([kind(cold.id), kind(coldUnique.id), kind(hotPlain.id), kind(hot.id)]).toEqual([undefined, 1, undefined, 1]);
    expect((await createPin(dir, store, { cap, tier: 'hot', months: 1, name: 'again' })).already).toBe(true);
  }, 30_000);

  it('unpin pauses the set, and the pause reaches the daemon keeper live list', async () => {
    const { dir, store, cap } = await setup();
    const made = await createPin(dir, store, { cap, tier: 'cold', months: 3, name: 'x' });
    const live = (await readOwnerConfig(dir))!.sets;
    await unpin(dir, made.id);
    expect((await listPins(dir))[0]!.paused).toBe(true);
    adoptNewSets(live, (await readOwnerConfig(dir))!.sets);
    expect(live[0]!.paused).toBe(true);
    await expect(unpin(dir, 'ffffffffffffffff')).rejects.toBeInstanceOf(PinRequestError);
  }, 30_000);

  it('says when one operator holds a hot pin, and stops saying it once the owner names another operator', async () => {
    const { dir, store, cap } = await setup({ hot: HOT });
    const made = await createPin(dir, store, { cap, tier: 'hot', months: 1, name: 'notes' });
    const cfg = (await readOwnerConfig(dir))!;
    const set = cfg.sets.find((s) => s.id === made.id)!;
    // the keeper placed the three copies on the hand-pinned hot list: one curator, one cohort
    set.deals.forEach((d, i) => {
      d.dealId = BigInt(i + 1);
      d.provider = { address: HOT[i] as `0x${string}`, endpoint: `/ip4/10.0.${i}.1/tcp/1/p2p/x${i}`, stake: 0n, pricePerGiBEpoch: 1n, capacityGiB: 1, region: 'ZZ' };
    });
    await writeOwnerConfig(dir, cfg);
    const [risky] = await listPins(dir);
    expect(risky!.operators).toMatchObject({ cap: 2, distinct: 1, singleOperatorRisk: true });
    expect(risky!.operators.note).toMatch(/^Single-operator risk: 3 of 3 shards/);
    expect(risky!.deals.map((d) => d.operator)).toEqual(['hot-list', 'hot-list', 'hot-list']);
    // the owner knows the third SSD node is run by someone else
    await writeOwnerConfig(dir, { ...cfg, cohorts: { [HOT[2]!]: 'Partner' } });
    const [spread] = await listPins(dir);
    expect(spread!.operators).toMatchObject({ distinct: 2, singleOperatorRisk: false });
    expect((await readOwnerConfig(dir))!.cohorts).toEqual({ [HOT[2]!]: 'Partner' });
  }, 30_000);

  it('prices in the token the chain reports: a 6-decimal tUSDC pin escrows cents, not 10^12 times more', async () => {
    const { dir, store, cap } = await setup({ hot: HOT });
    const in18 = await quoteForCap(dir, store, { cap, tier: 'hot', months: 1 });
    clearTokenMetaCache();
    token = chainToken(6, 'tUSDC');
    const q = await quoteForCap(dir, store, { cap, tier: 'hot', months: 1 });
    expect(q).toMatchObject({ decimals: 6, symbol: 'tUSDC', tokenUsd: 1 });
    // the same dollars: 1 tUSDC = $1, 1 tDRIVE = $0.01 → 100× fewer tokens, in 10^12× smaller units
    expect(Math.abs(q.totalUsd - in18.totalUsd) / in18.totalUsd).toBeLessThan(0.01);
    expect(Math.abs(Number(q.totalTokens) / 1e6 - Number(in18.totalTokens) / 1e18 / 100) / q.totalUsd).toBeLessThan(0.01);
    expect(q.totalTokens).toBeLessThan(1_000_000n); // under one tUSDC for a month of a small file
    const made = await createPin(dir, store, { cap, tier: 'hot', months: 1, name: 'x' });
    expect((await readOwnerConfig(dir))!.sets.find((s) => s.id === made.id)!.terms).toMatchObject({ decimals: 6, pricePerGiBEpoch: q.pricePerGiBEpoch });
  }, 30_000);

  it('refuses to quote a token nobody priced, until the owner sets --token-usd', async () => {
    const { dir, store, cap } = await setup();
    token = chainToken(18, 'MYSTERY');
    await expect(quoteForCap(dir, store, { cap, tier: 'cold', months: 1 })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/--token-usd/) });
    await writeOwnerConfig(dir, { ...(await readOwnerConfig(dir))!, tokenUsd: 2 });
    expect((await quoteForCap(dir, store, { cap, tier: 'cold', months: 1 })).tokenUsd).toBe(2);
  }, 30_000);

  it('pinning again reprices a pin priced in the wrong units while no deal is open, and the running keeper takes it', async () => {
    const { dir, store, cap } = await setup({ hot: HOT });
    const made = await createPin(dir, store, { cap, tier: 'hot', months: 1, name: 'x' }); // priced for an 18-decimal token
    const cfg = (await readOwnerConfig(dir))!;
    delete (cfg.sets[0]!.terms as { decimals?: number }).decimals; // as written before the field existed
    await writeOwnerConfig(dir, cfg);
    const live = (await readOwnerConfig(dir))!.sets;
    clearTokenMetaCache();
    token = chainToken(6, 'tUSDC');
    const again = await createPin(dir, store, { cap, tier: 'hot', months: 1, name: 'x' });
    expect(again).toMatchObject({ id: made.id, already: true, repriced: true });
    const terms = (await readOwnerConfig(dir))!.sets[0]!.terms;
    expect(terms.decimals).toBe(6);
    adoptNewSets(live, (await readOwnerConfig(dir))!.sets);
    expect(live[0]!.terms).toMatchObject({ decimals: 6, pricePerGiBEpoch: terms.pricePerGiBEpoch });
    // once a deal is open, the terms stay: that deal was opened on them
    const placed = (await readOwnerConfig(dir))!;
    placed.sets[0]!.deals[0]!.dealId = 7n;
    await writeOwnerConfig(dir, placed);
    clearTokenMetaCache();
    token = chainToken(18, 'tDRIVE');
    expect((await createPin(dir, store, { cap, tier: 'hot', months: 1, name: 'x' })).repriced).toBeUndefined();
    expect((await readOwnerConfig(dir))!.sets[0]!.terms.decimals).toBe(6);
  }, 30_000);

  it('a hot pin made on the old 1 h × 32 schedule keeps it through a reprice, its price scaled to that epoch', async () => {
    const { dir, store, cap } = await setup({ hot: HOT });
    const made = await createPin(dir, store, { cap, tier: 'hot', months: 1, name: 'x' }); // priced for 18 decimals
    const cfg = (await readOwnerConfig(dir))!;
    const now = cfg.sets[0]!.terms;
    // as an early pin: 1 h epochs, 32 challenges, six times the epochs at a sixth of the price each
    Object.assign(cfg.sets[0]!, { terms: { ...now, epochBlocks: 3_600n, challenges: 32, epochs: now.epochs * 6n, pricePerGiBEpoch: now.pricePerGiBEpoch / 6n } });
    await writeOwnerConfig(dir, cfg);
    clearTokenMetaCache();
    token = chainToken(6, 'tUSDC');
    const again = await createPin(dir, store, { cap, tier: 'hot', months: 1, name: 'x' });
    expect(again).toMatchObject({ id: made.id, repriced: true });
    const t = (await readOwnerConfig(dir))!.sets[0]!.terms;
    expect(t.epochBlocks).toBe(3_600n);
    expect(t.challenges).toBe(32);
    expect(t.decimals).toBe(6);
    const fresh = (await quoteForCap(dir, store, { cap, tier: 'hot', months: 1 }));
    // the same months, the same total: epochs × price per epoch matches today's 6 h quote (rounded up)
    expect(t.epochs).toBe(BigInt(fresh.epochs) * 6n);
    expect(t.pricePerGiBEpoch * 6n >= fresh.pricePerGiBEpoch).toBe(true);
    expect(t.pricePerGiBEpoch * 6n - fresh.pricePerGiBEpoch < 6n).toBe(true);
  }, 30_000);

  it('a node that is not set up to pay says so', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-pins-none-'));
    dirs.push(dir);
    await expect(listPins(dir)).resolves.toEqual([]);
    await expect(unpin(dir, 'ffffffffffffffff')).rejects.toMatchObject({ status: 409 });
  });
});

describe('rehearsal overrides apply on test chains only', () => {
  const sepolia = 'https://base-sepolia-rpc.publicnode.com';
  const mainnet = 'https://mainnet.base.org';
  it('lets repair delegates share a subnet only when asked and only on a test chain', () => {
    expect(repairAllowsSameSubnet(sepolia, { GHOSTDRIVE_REPAIR_LAN: '1' })).toBe(true);
    expect(repairAllowsSameSubnet(sepolia, {})).toBe(false);
    expect(repairAllowsSameSubnet(sepolia, { GHOSTDRIVE_REPAIR_LAN: 'true' })).toBe(false);
    expect(repairAllowsSameSubnet(mainnet, { GHOSTDRIVE_REPAIR_LAN: '1' })).toBe(false);
  });
  it('shortens the proof epoch only on a test chain', () => {
    expect(testEpochSeconds(sepolia, { GHOSTDRIVE_TEST_EPOCH_SECONDS: '600' })).toBe(600);
    expect(testEpochSeconds(mainnet, { GHOSTDRIVE_TEST_EPOCH_SECONDS: '600' })).toBeUndefined();
  });
  it('a test chain named only in the path, userinfo or a lookalike host is not a test chain', () => {
    const env = { GHOSTDRIVE_TEST_EPOCH_SECONDS: '600', GHOSTDRIVE_REPAIR_LAN: '1' };
    for (const url of ['https://mainnet.base.org/sepolia', 'https://localhost@mainnet.base.org/', 'https://127.0.0.1.evil.example/', 'https://notsepolia.example/']) {
      expect(testEpochSeconds(url, env)).toBeUndefined();
      expect(repairAllowsSameSubnet(url, env)).toBe(false);
    }
    expect(testEpochSeconds('http://127.0.0.1:8545', env)).toBe(600);
    expect(testEpochSeconds('https://api.calibration.node.glif.io', env)).toBe(600);
  });
});
