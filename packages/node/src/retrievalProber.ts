/**
 * The owner's retrieval prober (protocol retrievalProbe.ts, docs/PINNING.md "Retrieval probes"). While the daemon
 * keeps pins, it reads a random run of blocks of a random placed shard straight from the provider holding it, at
 * random times, through the same block exchange and want-list every read uses, and the exchange checks each block
 * against its CID. Results stay in <repo>/probes.json; once a day's tallies exist it signs one report and files it
 * on the rendezvous relays, and it reads other owners' reports there to score providers.
 *
 * A shard whose provider fails REPAIR_FAILS probes over REPAIR_SPAN_MS is handed to the shard keeper to move.
 */
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Libp2p, PeerId } from '@libp2p/interface';
import { peerIdFromString } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import {
  HOT_MIN_AGE_DAYS, LATENCY_BUCKETS, PROBE_SHARDS, ProbeBudget, SCORE_WINDOW_DAYS, hotRating, latencyBucket, nextProbeGap, planProbe,
  epochSigner, probeDay, probeReportKey, probeShardOf, providerScores, shouldRepair, signProbeReport, verifyProbeReport,
  type HotRating, type ProbeConditions, type ProbeOutcome, type ProbeTally, type ProbeTarget, type ProviderScore,
  type Signer, type SignedProbeReport,
} from '@ghostdrive/protocol';

/** Outcomes kept per shard. */
const HISTORY = 12;
/** Reports from other owners kept for scoring. */
const MAX_REPORTS = 4000;
/** How often the day's report is filed again (rendezvous entries live ten minutes) and others' are read. */
const PUBLISH_EVERY_MS = 8 * 60_000;
const COLLECT_EVERY_MS = 30 * 60_000;

export interface ProbeState {
  v: 1;
  /** `${setId}:${index}` → the provider probed and its recent outcomes. */
  shards: Record<string, { provider: string; history: ProbeOutcome[] }>;
  /** day → provider → this owner's tally. */
  tallies: Record<string, Record<string, { ok: number; fail: number; lats: number[] }>>;
  /** provider → when this node first saw it in a report or probe (its age, as this node knows it). */
  seen: Record<string, number>;
  /** Verified reports of other owners (and ours), latest per owner and day. */
  reports: SignedProbeReport[];
}

export const probesFile = (repoPath: string): string => join(repoPath, 'probes.json');

export async function readProbeState(repoPath: string): Promise<ProbeState> {
  try {
    const s = JSON.parse(await readFile(probesFile(repoPath), 'utf8')) as Partial<ProbeState>;
    return { v: 1, shards: s.shards ?? {}, tallies: s.tallies ?? {}, seen: s.seen ?? {}, reports: s.reports ?? [] };
  } catch { return { v: 1, shards: {}, tallies: {}, seen: {}, reports: [] }; }
}

async function writeProbeState(repoPath: string, s: ProbeState): Promise<void> {
  const tmp = `${probesFile(repoPath)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(s)}\n`, { mode: 0o600 });
  await rename(tmp, probesFile(repoPath));
}

/** A pin's health for Drive: when one of its shards last passed a probe, and how many providers passed in a day. */
export function pinHealth(state: ProbeState, setId: string, now = Date.now()): { verifiedAt: number | null; providersOk: number; providersProbed: number } {
  // An outcome dated after `now` (the clock was set back since the probe, or the state file is
  // damaged) is not evidence yet: counted, it would report a verification in the future and keep
  // its provider "recently ok" for as long as the date is ahead, however stale the real probes are.
  const mine = Object.entries(state.shards).filter(([k]) => k.startsWith(`${setId}:`))
    .map(([, v]) => ({ provider: v.provider, history: v.history.filter((o) => Number.isFinite(o.at) && o.at <= now) }));
  const passes = mine.flatMap((s) => s.history.filter((o) => o.ok).map((o) => o.at));
  const latest = (s: (typeof mine)[number]): ProbeOutcome | undefined =>
    s.history.reduce<ProbeOutcome | undefined>((a, o) => (!a || o.at >= a.at ? o : a), undefined);
  const recent = mine.filter((s) => { const l = latest(s); return !!l && now - l.at < 86_400_000; });
  const ok = new Set(recent.filter((s) => latest(s)!.ok).map((s) => s.provider));
  return { verifiedAt: passes.length ? Math.max(...passes) : null, providersOk: ok.size, providersProbed: new Set(recent.map((s) => s.provider)).size };
}

export interface ProberOptions {
  readonly libp2p: Libp2p;
  /** The block exchange's own fetch: the request a normal read sends. */
  readonly fetchManyFrom: (peer: PeerId, cids: readonly string[], timeoutMs?: number) => Promise<Map<string, Uint8Array>>;
  readonly identity: Signer;
  readonly repoPath: string;
  /** Placed shards of the pins this node keeps. */
  readonly targets: () => readonly ProbeTarget[];
  readonly conditions?: () => ProbeConditions;
  /** A shard that keeps failing: the keeper moves it to another provider. */
  readonly onRepair?: (setId: string, index: number, provider: string) => void;
  /** File and read rendezvous entries (RendezvousClient); absent: reports stay local. */
  readonly rendezvous?: {
    publish(key: string, blob: Uint8Array): Promise<number>;
    collect(key: string): Promise<Uint8Array[]>;
  };
  readonly now?: () => number;
  readonly rand?: () => number;
  readonly log?: (line: string) => void;
  readonly budget?: ProbeBudget;
}

export class RetrievalProber {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private loops: ReturnType<typeof setInterval>[] = [];
  private state: ProbeState | null = null;
  private readonly budget: ProbeBudget;
  readonly stats = { probes: 0, passed: 0, failed: 0, skipped: 0, repairs: 0, published: 0, collected: 0 };

  constructor(private readonly o: ProberOptions) {
    this.budget = o.budget ?? new ProbeBudget();
  }

  private now(): number { return this.o.now?.() ?? Date.now(); }
  private rand(): number { return this.o.rand?.() ?? Math.random(); }

  private async load(): Promise<ProbeState> {
    this.state ??= await readProbeState(this.o.repoPath);
    return this.state;
  }

  private async save(): Promise<void> { if (this.state) await writeProbeState(this.o.repoPath, this.state); }

  start(): void {
    if (this.timer) return;
    const schedule = (): void => {
      this.timer = setTimeout(() => { void this.probeOnce().catch(() => undefined).finally(schedule); }, nextProbeGap(() => this.rand()));
      (this.timer as { unref?: () => void }).unref?.();
    };
    schedule();
    const every = (ms: number, fn: () => Promise<unknown>): void => {
      const t = setInterval(() => { void fn().catch(() => undefined); }, ms + Math.floor(this.rand() * 60_000));
      (t as { unref?: () => void }).unref?.();
      this.loops.push(t);
    };
    every(PUBLISH_EVERY_MS, () => this.publish());
    every(COLLECT_EVERY_MS, () => this.collect());
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const t of this.loops) clearInterval(t);
    this.loops = [];
  }

  /** One probe now, if the budget and the host allow it. */
  async probeOnce(): Promise<'probed' | 'nothing' | string> {
    const plan = planProbe(this.o.targets(), () => this.rand());
    if (!plan) return 'nothing';
    const t0 = this.now();
    const why = this.budget.refuse(plan.cids.length, t0, this.o.conditions?.() ?? {});
    if (why) { this.stats.skipped += 1; return why; }
    const { target, cids } = plan;
    let got = new Map<string, Uint8Array>();
    const started = performance.now();
    try {
      const peer = peerIdFromString(target.endpoint.split('/p2p/').pop()!);
      // dial the listed endpoint first, as an offer or a rebuild does; then the ordinary want-list
      await this.o.libp2p.dial(multiaddr(target.endpoint)).catch(() => undefined);
      got = await this.o.fetchManyFrom(peer, cids, 20_000);
    } catch { got = new Map(); }
    const ms = Math.round(performance.now() - started);
    const ok = cids.every((c) => got.has(c));
    const bytes = [...got.values()].reduce((n, b) => n + b.length, 0);
    this.budget.spend(bytes, t0);
    await this.record(target, { at: t0, ok, ms });
    this.stats.probes += 1;
    this.stats[ok ? 'passed' : 'failed'] += 1;
    this.o.log?.(`probe: ${target.provider.slice(0, 10)}… ${ok ? 'ok' : 'FAILED'} (${cids.length} block(s), ${ms} ms)`);
    return 'probed';
  }

  private async record(target: ProbeTarget, outcome: ProbeOutcome): Promise<void> {
    const s = await this.load();
    const key = `${target.setId}:${target.index}`;
    const prev = s.shards[key];
    // a new provider for the shard starts a new history
    const entry = prev && prev.provider === target.provider ? prev : { provider: target.provider, history: [] };
    entry.history = [...entry.history, outcome].slice(-HISTORY);
    s.shards[key] = entry;
    const day = String(probeDay(outcome.at));
    s.tallies[day] ??= {};
    const t = s.tallies[day][target.provider] ?? { ok: 0, fail: 0, lats: [] };
    if (outcome.ok) { t.ok += 1; t.lats.push(latencyBucket(outcome.ms)); } else t.fail += 1;
    s.tallies[day][target.provider] = t;
    s.seen[target.provider] ??= outcome.at;
    for (const d of Object.keys(s.tallies)) if (Number(d) < probeDay(outcome.at) - SCORE_WINDOW_DAYS) delete s.tallies[d];
    await this.save();
    if (shouldRepair(entry.history)) {
      this.stats.repairs += 1;
      entry.history = [];
      await this.save();
      this.o.log?.(`probe: shard ${key} keeps failing at ${target.provider}; moving it`);
      this.o.onRepair?.(target.setId, target.index, target.provider);
    }
  }

  /** Today's report: this owner's tallies, nothing else. Null before the first probe of the day. */
  async report(): Promise<SignedProbeReport | null> {
    const s = await this.load();
    const day = probeDay(this.now());
    const today = s.tallies[String(day)];
    if (!today || !Object.keys(today).length) return null;
    const results: ProbeTally[] = Object.entries(today).map(([p, t]) => ({
      p, ok: t.ok, fail: t.fail, lat: t.lats.length ? [...t.lats].sort((a, b) => a - b)[t.lats.length >> 1]! : LATENCY_BUCKETS.length,
    }));
    // signed with the day's key, never the Ghost ID: the relay learns which providers someone checked, not who
    return signProbeReport(await epochSigner(this.o.identity, day), day, results);
  }

  /** Files today's report under this owner's key, and keeps it with the others for scoring. */
  async publish(): Promise<number> {
    const r = await this.report();
    if (!r) return 0;
    this.keep([r]);
    await this.save();
    if (!this.o.rendezvous) return 0;
    const blob = new TextEncoder().encode(JSON.stringify(r));
    const filed = await this.o.rendezvous.publish(probeReportKey(r.body.day, probeShardOf(r.signer)), blob).catch(() => 0);
    if (filed) this.stats.published += 1;
    return filed;
  }

  /** Reads other owners' reports for today and yesterday from the relays. */
  async collect(): Promise<number> {
    if (!this.o.rendezvous) return 0;
    const day = probeDay(this.now());
    const found: SignedProbeReport[] = [];
    for (const d of [day, day - 1]) {
      for (let shard = 0; shard < PROBE_SHARDS; shard++) {
        const blobs = await this.o.rendezvous.collect(probeReportKey(d, shard)).catch(() => [] as Uint8Array[]);
        for (const b of blobs) {
          try {
            const x = JSON.parse(new TextDecoder().decode(b)) as unknown;
            if (await verifyProbeReport(x, this.now())) found.push(x as SignedProbeReport);
          } catch { /* not a report */ }
        }
      }
    }
    this.keep(found);
    await this.save();
    this.stats.collected += found.length;
    return found.length;
  }

  private keep(reports: readonly SignedProbeReport[]): void {
    const s = this.state;
    if (!s) return;
    const byKey = new Map(s.reports.map((r) => [`${r.signer}:${r.body.day}`, r] as const));
    for (const r of reports) {
      byKey.set(`${r.signer}:${r.body.day}`, r);
      for (const t of r.body.results) s.seen[t.p] = Math.min(s.seen[t.p] ?? Infinity, r.body.day * 86_400_000);
    }
    const oldest = probeDay(this.now()) - SCORE_WINDOW_DAYS;
    s.reports = [...byKey.values()].filter((r) => r.body.day >= oldest).slice(-MAX_REPORTS);
  }

  /** Scores and the proposed hot ratings from the reports this node holds (dev view; the hot list is unchanged). */
  async scores(): Promise<{ scores: ProviderScore[]; ratings: HotRating[]; budget: ProbeBudget['spent']; stats: RetrievalProber['stats'] }> {
    const s = await this.load();
    const scores = providerScores(s.reports);
    const now = this.now();
    const ratings = scores.map((x) => hotRating(x, (now - (s.seen[x.provider] ?? now)) / 86_400_000, HOT_MIN_AGE_DAYS));
    return { scores, ratings, budget: this.budget.spent, stats: { ...this.stats } };
  }
}
