import { describe, expect, it } from 'vitest';
import { NetworkBlockstore } from '../networkBlockstore.js';
import { shuffled } from '../exchange.js';
import { MemStore, blockIds, readBlocks, simSwarm, type SimProfile } from './simSwarm.js';

const BLOCK = 16 * 1024;
const fast: SimProfile = { rttMs: 20, bytesPerMs: 4000 };

async function read(profiles: SimProfile[], n = 96, concurrency = 64) {
  const sim = simSwarm(profiles, BLOCK);
  const net = new NetworkBlockstore(sim.node, new MemStore(), sim.exchange, { provide: false, timeoutMs: 15_000 });
  const t0 = Date.now();
  const got = await readBlocks(net, blockIds(n), concurrency);
  return { sim, net, ms: Date.now() - t0, got };
}

describe('multipath retrieval', () => {
  it('reads every block from honest sources while one is dead and one lies', async () => {
    const { got, net, ms } = await read([fast, { ...fast, dead: true }, { rttMs: 5, bytesPerMs: 50_000, liar: true }, fast]);
    expect(got.every(Boolean)).toBe(true);
    expect(ms).toBeLessThan(5000); // the dead source alone would hold its share for the 15 s budget
    const liar = net.sources().find((s) => s.peer === 'peer-2');
    expect(liar?.banned).toBe(true);
    expect(liar?.rejected).toBeGreaterThan(0);
    expect(net.multipath.banned).toBe(1);
  });

  it('stops asking a source once it sent a block that fails its hash', async () => {
    const { sim } = await read([fast, { rttMs: 5, bytesPerMs: 50_000, liar: true }, fast], 128);
    // slow start lets an unmeasured source have a few blocks, then the ban keeps it out
    expect((sim.asked.get('peer-1') ?? []).length).toBeLessThanOrEqual(8);
  });

  it('cancels the dead source and hedges its blocks to a live one', async () => {
    const { got, sim, net } = await read([fast, fast, { ...fast, dead: true }]);
    expect(got.every(Boolean)).toBe(true);
    expect(net.multipath.hedged).toBeGreaterThan(0);
    expect(net.multipath.hedgeWins).toBeGreaterThan(0);
    expect(sim.cancelled).toBeGreaterThan(0);
  });

  it('hedges a slow holder only to sources that served blocks, never to connected peers without the file', async () => {
    // one slow holder (a relayed circuit on a busy machine) and ten connected peers that hold nothing: the relay
    // follow-up test on CI runners measured 1.75 requests per block this way, hedges going to the empty peers
    const holder: SimProfile = { rttMs: 60, bytesPerMs: 300 };
    const none: SimProfile = { ...fast, has: new Set() };
    const { got, sim, net } = await read([holder, ...Array.from({ length: 10 }, () => none)], 96);
    expect(got.every(Boolean)).toBe(true);
    const toEmpty = [...sim.asked].filter(([peer]) => peer !== 'peer-0').reduce((n, [, cids]) => n + cids.length, 0);
    // each empty peer is asked a few blocks once (slow start), then answers "none" and is left out
    expect(toEmpty).toBeLessThanOrEqual(10 * 4);
    expect(net.multipath.hedged).toBe(0);
  });

  it('gets faster with more sources', async () => {
    const one = await read([fast], 128, 128);
    const four = await read([fast, fast, fast, fast], 128, 128);
    expect(four.got.every(Boolean)).toBe(true);
    expect(four.ms).toBeLessThan(one.ms * 0.6);
    // every source did part of the work
    for (const s of four.net.sources()) expect(s.blocks).toBeGreaterThan(0);
  });

  it('does not let slow sources make the read slower than the fast one alone', async () => {
    const slow: SimProfile = { rttMs: 80, bytesPerMs: 100 };
    const alone = await read([fast], 96);
    const mixed = await read([fast, slow, slow, slow], 96);
    expect(mixed.got.every(Boolean)).toBe(true);
    expect(mixed.ms).toBeLessThan(alone.ms * 1.4 + 300);
    const f = mixed.net.sources().find((s) => s.peer === 'peer-0');
    expect(f?.blocks).toBeGreaterThan(48); // the fast source carried most of the file
  });

  it('asks for blocks out of order, each block once per source', async () => {
    const { sim } = await read([fast], 96);
    const asked = sim.asked.get('peer-0') ?? [];
    const ids = blockIds(96);
    expect([...asked].sort()).toEqual(ids);
    expect(asked).not.toEqual(ids);
  });

  it('removes stream counter entries once the last stream to a peer closes', async () => {
    const { net } = await read([fast, fast], 64);
    const streams = (net as unknown as { streams: Map<string, number> }).streams;
    expect(streams.size).toBe(0);
  });

  it('reports what each source delivered', async () => {
    const { net } = await read([fast, fast], 64);
    const total = net.sources().reduce((a, s) => a + s.blocks, 0);
    expect(total).toBeGreaterThanOrEqual(64);
    for (const s of net.sources()) {
      expect(s.requests).toBeGreaterThan(0);
      expect(s.ttfbMs).toBeGreaterThan(0);
    }
  });
});

describe('shuffled', () => {
  it('is a permutation', () => {
    const xs = Array.from({ length: 1000 }, (_, i) => i);
    const s = shuffled(xs);
    expect([...s].sort((a, b) => a - b)).toEqual(xs);
    expect(s).not.toEqual(xs);
  });
  it('handles more than 16,384 items (getRandomValues takes 64 KiB at a time)', () => {
    expect(shuffled(Array.from({ length: 40_000 }, (_, i) => i))).toHaveLength(40_000);
  });
});
