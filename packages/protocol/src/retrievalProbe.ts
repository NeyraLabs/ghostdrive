/**
 * Retrieval probes (docs/PINNING.md, "Retrieval probes"): an owner's node now and then reads a few blocks of a pinned
 * shard straight from the provider holding it, exactly as a normal read would, and checks them against the CIDs in
 * its own layout. On-chain storage proofs show a provider still holds the data; a probe shows it still hands it over.
 *
 *   indistinguishable  a probe is a plain want-list on the block protocol: a run of consecutive blocks of the shard,
 *                      from a random offset, sized like a reader's batch, at random times (exponential gaps with
 *                      jitter), never aligned to the proof epochs. Nothing in it says "audit".
 *   budgeted           at most PROBE_DAILY_BYTES and PROBE_DAILY_COUNT a day per owner; none on battery or a
 *                      metered link when the host says so.
 *   reported           each owner signs one report a day with a key of that day (epochSigner), never its Ghost ID:
 *                      the key is the same for every report of the day (a re-sent report replaces) and a stranger
 *                      cannot tie two days' keys to each other or to the owner. Per provider only pass and fail counts
 *                      and a latency bucket. No CID, file, set, size or time of a probe.
 *   scored             a provider's score is, per day, the trimmed median across that day's reporters, then the
 *                      median over the days of the window; within a day one owner is one vote however many
 *                      reports it sends, and the most extreme fifth on either side is dropped, so a handful of owners
 *                      can neither sink nor lift a provider.
 *
 * Scores are an input, not a gate yet: the hot list stays the owner's pinned list (PIN_TIERS) and DRIVE allocations
 * stay the formula it is; hotRating() is computed for a future DAO decision.
 */
import { signObject, verifyObject, type Json } from './signed.js';
import { Identity, type Signer } from './identity.js';
import type { ErasureLayout } from './erasure.js';
import { shardBlocks } from './erasure.js';

/** Bytes a node may spend on probes in a day (64 MiB: a few hot files' worth of reads, not a backup). */
export const PROBE_DAILY_BYTES = 64 * 1024 * 1024;
/** Probes a node may send in a day. */
export const PROBE_DAILY_COUNT = 48;
/** Mean gap between probes: about every 45 minutes, exponential so the next one cannot be predicted. */
export const PROBE_MEAN_GAP_MS = 45 * 60_000;
/** The shortest and longest gap, so a burst or a long silence never gives the schedule away. */
export const PROBE_MIN_GAP_MS = 5 * 60_000;
export const PROBE_MAX_GAP_MS = 4 * 3_600_000;
/** Blocks per probe: 1–16, the size of the batches a reader's want-lists carry (networkBlockstore: ~16 per stream). */
export const PROBE_MAX_RUN = 16;
/** Block size the budget assumes for a block it has not fetched yet. */
const BLOCK_ESTIMATE = 256 * 1024;
/** Latency buckets in ms: ≤250, ≤1000, ≤4000, slower. */
export const LATENCY_BUCKETS = [250, 1000, 4000] as const;
/** A provider is scored only when this many owners reported on it in the window. */
export const MIN_OWNERS = 3;
/** Fraction trimmed from each end before the median (with at least 5 owners). */
export const SCORE_TRIM = 0.2;
/** Days of reports a score looks at. */
export const SCORE_WINDOW_DAYS = 7;
/** A provider is rated for hot only after it has been seen this long. */
export const HOT_MIN_AGE_DAYS = 14;
/** Rating at which a provider would qualify for hot (input for a future decision). */
export const HOT_MIN_RATING = 0.9;
/** Failed probes in a row, spanning at least REPAIR_SPAN_MS, before a shard is moved to another provider. */
export const REPAIR_FAILS = 3;
export const REPAIR_SPAN_MS = 2 * 3_600_000;
/** Providers one report may carry. */
const MAX_REPORT_PROVIDERS = 64;
/** Probe counts above this in one report are not believed (48 a day is the cap). */
const MAX_REPORT_COUNT = 1000;

const DAY_MS = 86_400_000;
export const probeDay = (t: number): number => Math.floor(t / DAY_MS);

export function latencyBucket(ms: number): number {
  const i = LATENCY_BUCKETS.findIndex((b) => ms <= b);
  return i === -1 ? LATENCY_BUCKETS.length : i;
}

/**
 * The gap before the next probe: the minimum plus an exponential, drawn again when it would pass the maximum, so no
 * value repeats at the bounds (a clamp would pile probes up at exactly the minimum). `rand` is uniform in [0, 1).
 */
export function nextProbeGap(rand: () => number, meanMs = PROBE_MEAN_GAP_MS): number {
  const scale = Math.max(1, meanMs - PROBE_MIN_GAP_MS);
  for (let i = 0; i < 8; i++) {
    const gap = PROBE_MIN_GAP_MS - Math.log(1 - rand()) * scale;
    if (gap <= PROBE_MAX_GAP_MS) return Math.round(gap);
  }
  return Math.round(PROBE_MIN_GAP_MS + rand() * (PROBE_MAX_GAP_MS - PROBE_MIN_GAP_MS));
}

/** One shard under a deal, as the prober sees it. */
export interface ProbeTarget {
  readonly setId: string;
  readonly index: number;
  /** Provider wallet (lower-case). */
  readonly provider: string;
  /** Provider endpoint (multiaddr ending in /p2p/<peer>). */
  readonly endpoint: string;
  readonly layout: ErasureLayout;
  /** The deal's own whitened copy (replicas.ts), when the set keeps unique replicas: probed instead of the plain shard. */
  readonly cids?: readonly string[];
}

export interface ProbePlan {
  readonly target: ProbeTarget;
  /** Consecutive CIDs of the shard: what goes out as one want-list. */
  readonly cids: readonly string[];
}

/** Picks a shard at random and a run of its blocks from a random offset; null when nothing is placed. */
export function planProbe(targets: readonly ProbeTarget[], rand: () => number): ProbePlan | null {
  const pool = targets.filter((t) => t.provider && t.endpoint);
  if (!pool.length) return null;
  const target = pool[Math.floor(rand() * pool.length)]!;
  const blocks = target.cids ? [...target.cids] : shardBlocks(target.layout, target.index);
  if (!blocks.length) return null;
  const run = 1 + Math.floor(rand() * Math.min(PROBE_MAX_RUN, blocks.length));
  const start = Math.floor(rand() * (blocks.length - run + 1));
  return { target, cids: blocks.slice(start, start + run) };
}

/** What the host knows about its link and power; a probe waits while either says so. */
export interface ProbeConditions { readonly onBattery?: boolean; readonly metered?: boolean }

/** A day's probe budget for one owner node. */
export class ProbeBudget {
  private day = -1;
  private bytes = 0;
  private count = 0;
  private readonly maxBytes: number;
  private readonly maxCount: number;
  constructor(maxBytes = PROBE_DAILY_BYTES, maxCount = PROBE_DAILY_COUNT) {
    // An unusable cap (NaN, Infinity, zero or negative) falls back to the default: every comparison
    // against NaN is false, so a NaN cap would refuse nothing and the daily budget would not exist.
    this.maxBytes = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : PROBE_DAILY_BYTES;
    this.maxCount = Number.isFinite(maxCount) && maxCount > 0 ? maxCount : PROBE_DAILY_COUNT;
  }

  private roll(now: number): void {
    const d = probeDay(now);
    if (d !== this.day) { this.day = d; this.bytes = 0; this.count = 0; }
  }

  /** Why a probe of `blocks` blocks cannot go now, or null. */
  refuse(blocks: number, now: number, c: ProbeConditions = {}): string | null {
    this.roll(now);
    if (c.onBattery) return 'on battery';
    if (c.metered) return 'metered link';
    if (this.count >= this.maxCount) return 'daily probe count reached';
    if (this.bytes + blocks * BLOCK_ESTIMATE > this.maxBytes) return 'daily probe bytes reached';
    return null;
  }

  spend(bytes: number, now: number): void {
    this.roll(now);
    this.count += 1;
    // Only a real byte count is added: NaN would poison the total so the byte cap never refuses
    // again, and a negative count would hand budget back.
    if (Number.isFinite(bytes) && bytes > 0) this.bytes += bytes;
  }

  get spent(): { readonly day: number; readonly bytes: number; readonly count: number } { return { day: this.day, bytes: this.bytes, count: this.count }; }
}

/** One probe's result, kept only on the owner's node. */
export interface ProbeOutcome {
  readonly at: number;
  readonly ok: boolean;
  readonly ms: number;
}

/**
 * Whether a shard should move to another provider: the last REPAIR_FAILS probes all failed, the failures span at
 * least REPAIR_SPAN_MS (one bad hour is not enough), and nothing succeeded since.
 */
export function shouldRepair(history: readonly ProbeOutcome[]): boolean {
  if (history.length < REPAIR_FAILS) return false;
  const last = [...history].sort((a, b) => a.at - b.at).slice(-REPAIR_FAILS);
  if (!last.every((o) => !o.ok)) return false;
  return last[last.length - 1]!.at - last[0]!.at >= REPAIR_SPAN_MS;
}

// ── reports ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface ProbeTally {
  /** Provider wallet, lower-case. */
  readonly p: string;
  readonly ok: number;
  readonly fail: number;
  /** Median latency bucket of the passed probes (LATENCY_BUCKETS index); 3 when none passed. */
  readonly lat: number;
}

export interface ProbeReportBody { readonly v: 1; readonly day: number; readonly results: readonly ProbeTally[] }
export interface SignedProbeReport { readonly kind: 'probe_report'; readonly body: ProbeReportBody; readonly signer: string; readonly sig: string }

const WALLET = /^0x[0-9a-f]{40}$/;

function validTally(t: unknown): t is ProbeTally {
  const x = t as Record<string, unknown> | null;
  return !!x && typeof x.p === 'string' && WALLET.test(x.p)
    && Number.isSafeInteger(x.ok) && Number.isSafeInteger(x.fail) && Number.isSafeInteger(x.lat)
    && (x.ok as number) >= 0 && (x.fail as number) >= 0 && (x.ok as number) + (x.fail as number) > 0
    && (x.ok as number) + (x.fail as number) <= MAX_REPORT_COUNT && (x.lat as number) >= 0 && (x.lat as number) <= LATENCY_BUCKETS.length
    && Object.keys(x).length === 4;
}

/** Label of the message an owner's Ghost ID signs to derive one day's report key. */
export const PROBE_EPOCH_LABEL = 'ghostdrive/probe-epoch/v1/';

/**
 * The key an owner signs one day's probe report with. Ed25519 signatures are deterministic, so the Ghost ID's
 * signature of the day's label is a secret only the owner can make, the same every time: its hash seeds the day key.
 * Nothing ties two days' keys together or to the Ghost ID without that signature.
 */
export async function epochSigner(id: Signer, day: number): Promise<Signer> {
  if (!Number.isSafeInteger(day) || day < 0) throw new RangeError(`day ${day} out of range`);
  const sig = await id.sign(new TextEncoder().encode(`${PROBE_EPOCH_LABEL}${day}`));
  const seed = new Uint8Array(await crypto.subtle.digest('SHA-256', sig as BufferSource));
  try { return await Identity.fromSeed(seed); } finally { seed.fill(0); }
}

export async function signProbeReport(id: Signer, day: number, results: readonly ProbeTally[]): Promise<SignedProbeReport> {
  const merged = new Map<string, ProbeTally>();
  for (const r of results) merged.set(r.p.toLowerCase(), { p: r.p.toLowerCase(), ok: r.ok, fail: r.fail, lat: r.lat });
  const list = [...merged.values()].sort((a, b) => a.p.localeCompare(b.p)).slice(0, MAX_REPORT_PROVIDERS);
  return await signObject(id, 'probe_report', { v: 1, day, results: list as unknown as Json }) as unknown as SignedProbeReport;
}

/** A report that is well formed, signed by its signer, and about a day in [today − window, today]. */
export async function verifyProbeReport(x: unknown, now = Date.now(), windowDays = SCORE_WINDOW_DAYS): Promise<boolean> {
  const r = x as SignedProbeReport | null;
  if (!r || r.kind !== 'probe_report' || typeof r.signer !== 'string' || typeof r.sig !== 'string') return false;
  const b = r.body as unknown as Record<string, unknown>;
  if (!b || b.v !== 1 || !Number.isSafeInteger(b.day) || !Array.isArray(b.results)) return false;
  const today = probeDay(now);
  if ((b.day as number) > today || (b.day as number) < today - windowDays) return false;
  if (b.results.length === 0 || b.results.length > MAX_REPORT_PROVIDERS || !b.results.every(validTally)) return false;
  if (new Set(b.results.map((t) => t.p)).size !== b.results.length) return false;
  return verifyObject(r as never);
}

/**
 * The rendezvous key an owner files its report under for one day: one key per owner (relays cap the keys a peer may
 * hold), in one of 16 shards by its Ghost ID, so a reader asks 16 keys for a day and each holds at most 32 owners.
 */
export const PROBE_SHARDS = 16;
export function probeShardOf(ghostId: string): number {
  let h = 0;
  for (let i = 0; i < ghostId.length; i++) h = (h * 31 + ghostId.charCodeAt(i)) >>> 0;
  return h % PROBE_SHARDS;
}
export const probeReportKey = (day: number, shard: number): string => `gdprobe${day}s${shard}`;

// ── scores ───────────────────────────────────────────────────────────────────────────────────────────────────────

function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** The median after dropping `trim` of the values from each end (only when there are at least 5). */
export function trimmedMedian(xs: readonly number[], trim = SCORE_TRIM): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const cut = s.length >= 5 ? Math.floor(s.length * trim) : 0;
  return median(s.slice(cut, s.length - cut));
}

export interface ProviderScore {
  readonly provider: string;
  /** Reporters a day on it, the median over the window's days (a reporter is one owner's key of one day). */
  readonly owners: number;
  /** Median over the days of each day's trimmed median pass rate, 0–1. */
  readonly availability: number;
  /** Trimmed median latency bucket (LATENCY_BUCKETS index; fractional when owners differ). */
  readonly latency: number;
  /** Enough owners to mean something (MIN_OWNERS). */
  readonly sufficient: boolean;
}

/**
 * Scores from verified reports. Reporters are day keys (epochSigner), so they are met one day at a time: each day,
 * a reporter is one vote per provider (its latest report of the day counts) and the day's trimmed median is taken;
 * the score is then the median over the days on which at least `minOwners` reporters met (all days when none did,
 * and the score is then not `sufficient`). `owners` is the median number of reporters on those days.
 */
export function providerScores(reports: readonly SignedProbeReport[], minOwners = MIN_OWNERS): ProviderScore[] {
  // latest report per (reporter, day): a re-sent report replaces, never adds
  const latest = new Map<string, SignedProbeReport>();
  for (const r of reports) latest.set(`${r.signer}:${r.body.day}`, r);
  // provider → day → reporter → tallies
  const per = new Map<string, Map<number, Map<string, { ok: number; fail: number; lat: number | null }>>>();
  for (const r of latest.values()) {
    for (const t of r.body.results) {
      const byDay = per.get(t.p) ?? new Map<number, Map<string, { ok: number; fail: number; lat: number | null }>>();
      const byReporter = byDay.get(r.body.day) ?? new Map<string, { ok: number; fail: number; lat: number | null }>();
      byReporter.set(r.signer, { ok: t.ok, fail: t.fail, lat: t.ok > 0 ? t.lat : null });
      byDay.set(r.body.day, byReporter);
      per.set(t.p, byDay);
    }
  }
  return [...per.entries()].map(([provider, byDay]) => {
    const days = [...byDay.values()].map((byReporter) => {
      const rs = [...byReporter.values()];
      return {
        reporters: rs.length,
        availability: trimmedMedian(rs.map((o) => o.ok / (o.ok + o.fail))),
        latency: trimmedMedian(rs.map((o) => o.lat ?? LATENCY_BUCKETS.length)),
      };
    });
    // A day only counts once enough reporters met on it: a lone key on a quiet day cannot sink or lift a provider.
    const met = days.filter((d) => d.reporters >= minOwners);
    const use = met.length ? met : days;
    const owners = met.length ? median(met.map((d) => d.reporters)) : Math.max(...days.map((d) => d.reporters));
    return {
      provider, owners, availability: median(use.map((d) => d.availability)), latency: median(use.map((d) => d.latency)),
      sufficient: met.length > 0,
    };
  }).sort((a, b) => b.availability - a.availability || a.latency - b.latency || a.provider.localeCompare(b.provider));
}

/** How much each latency bucket keeps of a provider's availability in its hot rating. */
const SPEED = [1, 0.9, 0.6, 0.25] as const;

export interface HotRating {
  readonly provider: string;
  /** availability × speed, 0–1; 0 when not rated. */
  readonly rating: number;
  /** Would qualify for hot under the proposed rule (not applied: the hot list is still the pinned one). */
  readonly qualifies: boolean;
  /** Why it is not rated or does not qualify. */
  readonly reason: string | null;
}

/** The proposed hot admission rating: availability × speed, for providers seen at least HOT_MIN_AGE_DAYS. */
export function hotRating(score: ProviderScore, ageDays: number, minAgeDays = HOT_MIN_AGE_DAYS): HotRating {
  const b = Math.min(SPEED.length - 1, Math.max(0, Math.round(score.latency)));
  const rating = score.sufficient && Number.isFinite(score.availability) ? score.availability * SPEED[b]! : 0;
  const reason = !score.sufficient ? `reports from ${score.owners} of ${MIN_OWNERS} owners needed`
    : ageDays < minAgeDays ? `seen ${Math.floor(ageDays)} of ${minAgeDays} days`
      : rating < HOT_MIN_RATING ? `rating ${rating.toFixed(2)} below ${HOT_MIN_RATING}` : null;
  return { provider: score.provider, rating: Math.round(rating * 1000) / 1000, qualifies: reason === null, reason };
}
