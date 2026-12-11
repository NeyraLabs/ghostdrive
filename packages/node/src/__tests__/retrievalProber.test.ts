import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Identity, MemoryBlockstore, ProbeBudget, planErasure, probeDay, shardBlocks, type ErasureLayout, type ProbeTarget } from '@ghostdrive/protocol';
import { GhostNode } from '../host.js';
import { RetrievalProber, pinHealth, readProbeState } from '../retrievalProber.js';

const nodes: GhostNode[] = [];
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(nodes.map((n) => n.stop()));
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

async function node(): Promise<GhostNode> {
  const n = await GhostNode.create({
    listen: ['/ip4/127.0.0.1/tcp/0'], identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)),
    blocks: new MemoryBlockstore(), fetchTimeoutMs: 500,
  });
  nodes.push(n);
  return n;
}

async function dir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'gd-probe-'));
  dirs.push(d);
  return d;
}

/** A hot-style pin (RS(1,2)) of 24 blocks; the provider holds shard 0. */
async function pinnedOn(provider: GhostNode): Promise<{ layout: ErasureLayout; target: ProbeTarget }> {
  const blocks = Array.from({ length: 24 }, () => new Uint8Array(randomBytes(4096)));
  const { layout } = await planErasure(blocks, 1, 2);
  const cids = shardBlocks(layout, 0);
  for (let i = 0; i < cids.length; i++) await provider.local.put(cids[i]!, blocks[i]!);
  const endpoint = provider.addresses.find((a) => a.includes('/tcp/'))!;
  return { layout, target: { setId: 'abcd1234abcd1234', index: 0, provider: `0x${'a'.repeat(40)}`, endpoint, layout } };
}

function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

describe('retrieval prober', () => {
  it('reads a run of the shard with the same want-list a normal read sends, and records a pass', async () => {
    const provider = await node();
    const owner = await node();
    const { target } = await pinnedOn(provider);
    const calls: { peer: string; cids: readonly string[] }[] = [];
    const repo = await dir();
    const prober = new RetrievalProber({
      libp2p: owner.libp2p, identity: owner.identity, repoPath: repo, targets: () => [target], rand: seeded(5),
      fetchManyFrom: async (peer, cids, ms) => { calls.push({ peer: peer.toString(), cids }); return owner.exchange.fetchManyFrom(peer, cids, ms); },
    });
    const sent = { ...owner.exchange.stats };
    const served = provider.exchange.stats.served;
    expect(await prober.probeOnce()).toBe('probed');
    expect(prober.stats.passed).toBe(1);
    const n = calls[0]!.cids.length;
    // one want-list of n CIDs on the ordinary block protocol, served like any reader's request
    expect(owner.exchange.stats.requests - sent.requests).toBe(1);
    expect(owner.exchange.stats.wanted - sent.wanted).toBe(n);
    expect(provider.exchange.stats.served - served).toBe(n);
    expect(calls[0]!.peer).toBe(provider.libp2p.peerId.toString());
    // a normal read of the same blocks leaves exactly the same trace
    const viaRead = { ...owner.exchange.stats };
    const servedRead = provider.exchange.stats.served;
    await owner.exchange.fetchManyFrom(provider.libp2p.peerId, calls[0]!.cids, 5000);
    expect(owner.exchange.stats.requests - viaRead.requests).toBe(1);
    expect(owner.exchange.stats.wanted - viaRead.wanted).toBe(n);
    expect(provider.exchange.stats.served - servedRead).toBe(n);
    // the probe's blocks were not written into the owner's store
    for (const c of calls[0]!.cids) expect(await owner.local.has(c)).toBe(false);
    const state = await readProbeState(repo);
    expect(pinHealth(state, target.setId)).toMatchObject({ providersOk: 1, providersProbed: 1 });
    expect(pinHealth(state, target.setId).verifiedAt).not.toBeNull();
  });

  it('hands a shard to the keeper after failures spanning two hours', async () => {
    const empty = await node();
    const owner = await node();
    const { target } = await pinnedOn(await node());
    const lying = { ...target, endpoint: empty.addresses.find((a) => a.includes('/tcp/'))! };
    let t = Date.UTC(2026, 10, 8, 9);
    const repairs: [string, number][] = [];
    const prober = new RetrievalProber({
      libp2p: owner.libp2p, identity: owner.identity, repoPath: await dir(), targets: () => [lying], rand: seeded(9), now: () => t,
      fetchManyFrom: (peer, cids, ms) => owner.exchange.fetchManyFrom(peer, cids, Math.min(ms ?? 1000, 1000)),
      onRepair: (setId, index) => repairs.push([setId, index]),
    });
    await prober.probeOnce(); t += 3_600_000;
    await prober.probeOnce();
    expect(repairs).toHaveLength(0);
    t += 3_600_000;
    await prober.probeOnce();
    expect(prober.stats.failed).toBe(3);
    expect(repairs).toEqual([[target.setId, 0]]);
  });

  it('stays inside the daily budget and waits on battery', async () => {
    const provider = await node();
    const owner = await node();
    const { target } = await pinnedOn(provider);
    let battery = true;
    const prober = new RetrievalProber({
      libp2p: owner.libp2p, identity: owner.identity, repoPath: await dir(), targets: () => [target], rand: seeded(3),
      fetchManyFrom: (peer, cids, ms) => owner.exchange.fetchManyFrom(peer, cids, ms), conditions: () => ({ onBattery: battery }),
      budget: new ProbeBudget(64 * 1024 * 1024, 2),
    });
    expect(await prober.probeOnce()).toBe('on battery');
    battery = false;
    expect(await prober.probeOnce()).toBe('probed');
    expect(await prober.probeOnce()).toBe('probed');
    expect(await prober.probeOnce()).toBe('daily probe count reached');
  });

  it('files a signed report, reads the others, and scores the provider across owners', async () => {
    const provider = await node();
    const { target } = await pinnedOn(provider);
    const board = new Map<string, Map<string, Uint8Array>>();
    const owners = await Promise.all([0, 1, 2].map(async (i) => {
      const n = await node();
      const id = await Identity.fromSeed(new Uint8Array(32).fill(i + 1));
      return new RetrievalProber({
        libp2p: n.libp2p, identity: id, repoPath: await dir(), targets: () => [target], rand: seeded(20 + i),
        fetchManyFrom: (peer, cids, ms) => n.exchange.fetchManyFrom(peer, cids, ms),
        rendezvous: {
          publish: async (key, blob) => { const m = board.get(key) ?? new Map(); m.set(id.ghostId, blob); board.set(key, m); return 1; },
          collect: async (key) => [...(board.get(key)?.values() ?? [])],
        },
      });
    }));
    for (const p of owners) { await p.probeOnce(); expect(await p.publish()).toBe(1); }
    const report = await owners[0]!.report();
    expect(report!.body.day).toBe(probeDay(Date.now()));
    expect(JSON.stringify(report)).not.toContain(target.setId);
    expect(JSON.stringify(report)).not.toMatch(/bafk/);
    expect(await owners[0]!.collect()).toBe(3);
    const { scores, ratings } = await owners[0]!.scores();
    expect(scores[0]).toMatchObject({ provider: target.provider, owners: 3, availability: 1, sufficient: true });
    // the proposed hot rating waits for the minimum age; nothing here changes the hot list
    expect(ratings[0]!.qualifies).toBe(false);
  });
});

describe('retrieval prober lifecycle', () => {
  it('does not record a probe that finishes after stop(), or hand its shard to the keeper', async () => {
    const owner = await node();
    const repo = await dir();
    const provider = `0x${'a'.repeat(40)}`;
    const t = Date.UTC(2026, 10, 8, 12);
    // two earlier failures: this third one, spanning two hours, would hand the shard to the keeper
    await writeFile(join(repo, 'probes.json'), JSON.stringify({
      v: 1, tallies: {}, seen: {}, reports: [],
      shards: { 'abcd1234abcd1234:0': { provider, history: [{ at: t - 7_200_000, ok: false, ms: 1 }, { at: t - 3_600_000, ok: false, ms: 1 }] } },
    }));
    let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const fetching = new Promise<void>((r) => { entered = r; });
    const repairs: [string, number][] = [];
    const prober = new RetrievalProber({
      libp2p: owner.libp2p, identity: owner.identity, repoPath: repo, now: () => t, rand: () => 0,
      targets: () => [{ setId: 'abcd1234abcd1234', index: 0, provider, layout: {} as never, cids: ['bafkrei-probe'],
        endpoint: owner.addresses.find((a) => a.includes('/tcp/'))! }],
      fetchManyFrom: async () => { entered(); await gate; return new Map(); },
      onRepair: (setId, index) => repairs.push([setId, index]),
    });
    const probing = prober.probeOnce();
    await fetching;
    prober.stop();
    release();
    expect(await probing).toBe('stopped');
    expect(repairs).toEqual([]);
    expect(prober.stats.probes).toBe(0);
    expect((await readProbeState(repo)).shards['abcd1234abcd1234:0']!.history).toHaveLength(2);
  });
});

describe('shard keeper retire', () => {
  it('queues only placed shards of pins that are still kept', async () => {
    const { ShardKeeper } = await import('../replacement.js');
    const keeper = new ShardKeeper({} as never);
    const set = { layout: {} as never, terms: {} as never, deals: [{ index: 0, dealId: 7n, provider: null }, { index: 1, dealId: null, provider: null }] };
    expect(keeper.retire(set, 0)).toBe(true);
    expect(keeper.retire(set, 1)).toBe(false);
    expect(keeper.retire({ ...set, paused: true }, 0)).toBe(false);
    expect(keeper.retire(set, 5)).toBe(false);
  });
});
