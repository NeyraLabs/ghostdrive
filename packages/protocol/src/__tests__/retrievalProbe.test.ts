import { describe, expect, it } from 'vitest';
import {
  HOT_MIN_AGE_DAYS, PROBE_DAILY_COUNT, PROBE_MAX_GAP_MS, PROBE_MAX_RUN, PROBE_MIN_GAP_MS, REPAIR_SPAN_MS, ProbeBudget,
  hotRating, latencyBucket, nextProbeGap, planProbe, probeDay, probeReportKey, probeShardOf, providerScores, shardBlocks,
  shouldRepair, signProbeReport, trimmedMedian, verifyProbeReport, epochSigner, Identity, type ErasureLayout, type ProbeTarget,
  type SignedProbeReport,
} from '../index.js';

/** A seeded generator, so the statistical tests are repeatable. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

const cid = (i: number): string => `bafkrei${String(i).padStart(52, 'a')}`;
/** A hot-style layout: RS(1,2), 40 stripes, so each shard is 40 blocks. */
const layout: ErasureLayout = {
  v: 1, k: 1, m: 2,
  stripes: Array.from({ length: 40 }, (_, i) => ({ data: [cid(i * 3)], parity: [cid(i * 3 + 1), cid(i * 3 + 2)] })) as never,
};
const target = (index: number, provider = `0x${String(index).repeat(40)}`): ProbeTarget => ({ setId: 'set1', index, provider, endpoint: '/ip4/1.2.3.4/tcp/1/p2p/12D3KooWExample', layout });
const wallet = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;
const day = probeDay(Date.now());

describe('probe planning', () => {
  it('asks for a run of consecutive blocks of one shard, sized like a reader batch', () => {
    const r = rng(1);
    const runs = new Set<number>();
    for (let i = 0; i < 500; i++) {
      const p = planProbe([target(0), target(1), target(2)], r)!;
      const blocks = shardBlocks(layout, p.target.index);
      const at = blocks.indexOf(p.cids[0]!);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(p.cids).toEqual(blocks.slice(at, at + p.cids.length));
      expect(p.cids.length).toBeGreaterThanOrEqual(1);
      expect(p.cids.length).toBeLessThanOrEqual(PROBE_MAX_RUN);
      runs.add(p.cids.length);
    }
    // varied sizes, not one tell-tale shape
    expect(runs.size).toBeGreaterThan(8);
  });

  it('never targets an unplaced shard and returns null when nothing is placed', () => {
    expect(planProbe([], rng(2))).toBeNull();
    expect(planProbe([{ ...target(0), endpoint: '' }], rng(2))).toBeNull();
  });

  it('spaces probes at random, inside the bounds, never on a fixed beat', () => {
    const r = rng(3);
    const gaps = Array.from({ length: 2000 }, () => nextProbeGap(r));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(PROBE_MIN_GAP_MS);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(PROBE_MAX_GAP_MS);
    expect(new Set(gaps).size).toBeGreaterThan(1990);
    const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    expect(mean).toBeGreaterThan(30 * 60_000);
    expect(mean).toBeLessThan(60 * 60_000);
    // no hour-aligned clustering (proof epochs are 6 h and 12 h): within-hour phase spreads over the hour
    let t = 0;
    const phases = new Array<number>(6).fill(0);
    for (const g of gaps) { t += g; phases[Math.floor((t % 3_600_000) / 600_000)]! += 1; }
    for (const p of phases) expect(p).toBeGreaterThan(gaps.length / 6 * 0.6);
  });
});

describe('probe budget', () => {
  it('caps probes and bytes per day and resets the next day', () => {
    const b = new ProbeBudget(4 * 256 * 1024 * 10, 3);
    const t = Date.UTC(2026, 10, 8, 12);
    for (let i = 0; i < 3; i++) { expect(b.refuse(4, t)).toBeNull(); b.spend(4 * 256 * 1024, t); }
    expect(b.refuse(1, t)).toBe('daily probe count reached');
    expect(b.refuse(1, t + 86_400_000)).toBeNull();
  });

  it('refuses a probe that would pass the byte cap', () => {
    const b = new ProbeBudget(1024 * 1024, PROBE_DAILY_COUNT);
    expect(b.refuse(4, 0)).toBeNull();
    expect(b.refuse(5, 0)).toBe('daily probe bytes reached');
  });

  it('waits on battery and on a metered link', () => {
    const b = new ProbeBudget();
    expect(b.refuse(1, 0, { onBattery: true })).toBe('on battery');
    expect(b.refuse(1, 0, { metered: true })).toBe('metered link');
  });
});

describe('repair trigger', () => {
  const h = (xs: [number, boolean][]) => xs.map(([at, ok]) => ({ at, ok, ms: 100 }));
  it('moves a shard after three failures spanning two hours', () => {
    expect(shouldRepair(h([[0, false], [3_600_000, false], [REPAIR_SPAN_MS, false]]))).toBe(true);
  });
  it('does not for one bad hour, or when a probe passed since', () => {
    expect(shouldRepair(h([[0, false], [600_000, false], [1_200_000, false]]))).toBe(false);
    expect(shouldRepair(h([[0, false], [3_600_000, true], [REPAIR_SPAN_MS, false]]))).toBe(false);
    expect(shouldRepair(h([[0, false], [REPAIR_SPAN_MS, false]]))).toBe(false);
  });
  it('moves a shard probed often, where no three failures in a row span two hours', () => {
    const every = (gapMs: number, n: number) => h(Array.from({ length: n }, (_, i) => [i * gapMs, false] as [number, boolean]));
    expect(shouldRepair(every(50 * 60_000, 12))).toBe(true);
    expect(shouldRepair(every(50 * 60_000, 3))).toBe(false);
    expect(shouldRepair(every(50 * 60_000, 4))).toBe(true);
    expect(shouldRepair(every(59 * 60_000, 12))).toBe(true);
    expect(shouldRepair(every(30 * 60_000, 12))).toBe(true);
  });
  it('does not unqualify a streak when another probe fails', () => {
    const three: [number, boolean][] = [[0, false], [3_600_000, false], [REPAIR_SPAN_MS, false]];
    expect(shouldRepair(h(three))).toBe(true);
    expect(shouldRepair(h([...three, [REPAIR_SPAN_MS + 360_000, false]]))).toBe(true);
  });
  it('counts only the failures since the last pass', () => {
    const long: [number, boolean][] = Array.from({ length: 12 }, (_, i) => [i * 50 * 60_000, false]);
    expect(shouldRepair(h([...long, [10 * 3_600_000, true], [11 * 3_600_000, false]]))).toBe(false);
    expect(shouldRepair(h([...long, [10 * 3_600_000, true], [10 * 3_600_000 + 600_000, false],
      [10 * 3_600_000 + 1_200_000, false], [10 * 3_600_000 + 1_800_000, false]]))).toBe(false);
    expect(shouldRepair(h([...long, [10 * 3_600_000, true], [11 * 3_600_000, false],
      [12 * 3_600_000, false], [13 * 3_600_000, false]]))).toBe(true);
    expect(shouldRepair(h([[13 * 3_600_000, false], [11 * 3_600_000, false], [12 * 3_600_000, false]]))).toBe(true);
    expect(shouldRepair([])).toBe(false);
  });
});

describe('reports', () => {
  it('carry only provider, counts and a latency bucket, signed by the owner', async () => {
    const id = await Identity.fromSeed(new Uint8Array(32).fill(7));
    const r = await signProbeReport(id, day, [{ p: wallet(1).toUpperCase().replace('0X', '0x'), ok: 3, fail: 1, lat: 1 }]);
    expect(await verifyProbeReport(r)).toBe(true);
    expect(Object.keys(r.body).sort()).toEqual(['day', 'results', 'v']);
    expect(Object.keys(r.body.results[0]!).sort()).toEqual(['fail', 'lat', 'ok', 'p']);
    expect(r.body.results[0]!.p).toBe(wallet(1));
    expect(JSON.stringify(r)).not.toMatch(/bafk|set|cid|bytes/i);
  });

  it('are refused when tampered, stale, from the future or malformed', async () => {
    const id = await Identity.fromSeed(new Uint8Array(32).fill(8));
    const r = await signProbeReport(id, day, [{ p: wallet(2), ok: 1, fail: 0, lat: 0 }]);
    expect(await verifyProbeReport({ ...r, body: { ...r.body, results: [{ p: wallet(2), ok: 9, fail: 0, lat: 0 }] } })).toBe(false);
    expect(await verifyProbeReport(await signProbeReport(id, day - 30, [{ p: wallet(2), ok: 1, fail: 0, lat: 0 }]))).toBe(false);
    expect(await verifyProbeReport(await signProbeReport(id, day + 1, [{ p: wallet(2), ok: 1, fail: 0, lat: 0 }]))).toBe(false);
    expect(await verifyProbeReport(await signProbeReport(id, day, [{ p: 'not a wallet', ok: 1, fail: 0, lat: 0 }]))).toBe(false);
    expect(await verifyProbeReport(await signProbeReport(id, day, [{ p: wallet(2), ok: 5000, fail: 0, lat: 0 }]))).toBe(false);
  });

  it('are signed with a key of the day: the same all day, another tomorrow, never the Ghost ID', async () => {
    const id = await Identity.fromSeed(new Uint8Array(32).fill(9));
    const today = await epochSigner(id, day);
    expect((await epochSigner(id, day)).ghostId).toBe(today.ghostId);
    expect((await epochSigner(id, day + 1)).ghostId).not.toBe(today.ghostId);
    expect(today.ghostId).not.toBe(id.ghostId);
    const other = await epochSigner(await Identity.fromSeed(new Uint8Array(32).fill(10)), day);
    expect(other.ghostId).not.toBe(today.ghostId);
    const r = await signProbeReport(today, day, [{ p: wallet(1), ok: 2, fail: 0, lat: 0 }]);
    expect(await verifyProbeReport(r)).toBe(true);
    expect(r.signer).toBe(today.ghostId);
    expect(JSON.stringify(r)).not.toContain(id.ghostId);
    // two reports of one owner on one day dedupe to one vote
    const again = await signProbeReport(await epochSigner(id, day), day, [{ p: wallet(1), ok: 0, fail: 2, lat: 3 }]);
    expect(again.signer).toBe(r.signer);
  });

  it('are filed under one key per owner', () => {
    expect(probeReportKey(day, probeShardOf('ghost-a'))).toMatch(/^[a-z0-9]{10,128}$/);
    expect(probeShardOf('ghost-a')).toBe(probeShardOf('ghost-a'));
  });

  it('bucket latency coarsely', () => {
    expect([latencyBucket(10), latencyBucket(800), latencyBucket(3000), latencyBucket(9000)]).toEqual([0, 1, 2, 3]);
  });
});

describe('scores', () => {
  const rep = (signer: string, d: number, p: string, ok: number, fail: number, lat = 0): SignedProbeReport =>
    ({ kind: 'probe_report', signer, sig: 'x', body: { v: 1, day: d, results: [{ p, ok, fail, lat }] } });

  it('trimmed median ignores the extremes', () => {
    expect(trimmedMedian([0, 0.95, 0.96, 0.97, 1, 1, 1, 1, 1, 1])).toBeCloseTo(1, 5);
    expect(trimmedMedian([0.9, 0.9, 0.9])).toBe(0.9);
  });

  it('one owner is one vote, however many reports it sends', () => {
    const p = wallet(3);
    const honest = Array.from({ length: 5 }, (_, i) => rep(`honest${i}`, day, p, 10, 0));
    const spam = Array.from({ length: 50 }, (_, d) => rep('hater', day - (d % 7), p, 0, 100));
    const [s] = providerScores([...honest, ...spam]);
    expect(s!.owners).toBe(6);
    expect(s!.availability).toBe(1);
  });

  it('a minority of sybil owners can neither sink nor lift a provider', () => {
    const good = wallet(4);
    const bad = wallet(5);
    const both = (signer: string): SignedProbeReport => ({ kind: 'probe_report', signer, sig: 'x', body: { v: 1, day, results: [{ p: good, ok: 9, fail: 1, lat: 0 }, { p: bad, ok: 2, fail: 8, lat: 0 }] } });
    const reports = [
      ...Array.from({ length: 8 }, (_, i) => both(`o${i}`)),
      ...Array.from({ length: 2 }, (_, i) => rep(`sybil${i}`, day, good, 0, 50)),
      ...Array.from({ length: 2 }, (_, i) => rep(`friend${i}`, day, bad, 50, 0)),
    ];
    const scores = new Map(providerScores(reports).map((s) => [s.provider, s]));
    expect(scores.get(good)!.availability).toBeCloseTo(0.9, 5);
    expect(scores.get(bad)!.availability).toBeCloseTo(0.2, 5);
  });

  it('a later report of the same owner and day replaces the earlier one', () => {
    const p = wallet(6);
    const [s] = providerScores([rep('a', day, p, 0, 5), rep('a', day, p, 5, 0), rep('b', day, p, 5, 0), rep('c', day, p, 5, 0)]);
    expect(s!.availability).toBe(1);
  });

  it('a lone reporter on a quiet day cannot move a provider scored on busier days', () => {
    const p = wallet(8);
    const busy = Array.from({ length: 4 }, (_, i) => rep(`k${i}`, day, p, 10, 0));
    const lone = Array.from({ length: 6 }, (_, d) => rep(`lone${d}`, day - 1 - d, p, 0, 10));
    const [s] = providerScores([...busy, ...lone]);
    expect(s!.availability).toBe(1);
    expect(s!.sufficient).toBe(true);
    expect(s!.owners).toBe(4);
  });

  it('needs reports from several owners before a score counts', () => {
    const p = wallet(7);
    const [s] = providerScores([rep('a', day, p, 5, 0), rep('b', day, p, 5, 0)]);
    expect(s!.sufficient).toBe(false);
    expect(hotRating(s!, 100).rating).toBe(0);
  });
});

describe('hot rating (proposed, not a gate)', () => {
  const score = (availability: number, latency: number, owners = 5) => ({ provider: wallet(9), owners, availability, latency, sufficient: owners >= 3 });
  it('is availability × speed for providers old enough', () => {
    expect(hotRating(score(1, 0), HOT_MIN_AGE_DAYS)).toMatchObject({ rating: 1, qualifies: true });
    expect(hotRating(score(0.98, 1), 30).rating).toBeCloseTo(0.882, 3);
    expect(hotRating(score(1, 3), 30).qualifies).toBe(false);
  });
  it('waits for the minimum age', () => {
    expect(hotRating(score(1, 0), 3)).toMatchObject({ qualifies: false, reason: `seen 3 of ${HOT_MIN_AGE_DAYS} days` });
  });
});
