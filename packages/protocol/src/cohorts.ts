/**
 * Operator cohorts: who runs the providers holding a file's shards (docs/PINNING.md, "Operator cohorts").
 *
 * Distinct wallets, peers and subnets (market.ts) keep one machine or one network from taking out more than one shard,
 * but one operator can run many wallets on many networks: a network may start with every hot copy on the nodes of one
 * operator. A cohort is the set of providers one party controls; losing the whole cohort at once (an account closed,
 * a bill unpaid, a jurisdiction) must still leave any k shards. So a file of k + m shards keeps at most m shards in
 * one cohort: cold RS(10,4) at most 4, hot RS(1,2) at most 2 of its 3 copies.
 *
 * Where a provider's cohort comes from, first answer wins:
 *   1. the owner's own map (owner.json `cohorts`): what the person knows about who runs what;
 *   2. what the provider declares (its `operator`, sent over the authenticated provider-id stream, endpointProof.ts);
 *   3. the pinned hot list, curated by hand by one party, counts as one cohort until its providers say otherwise;
 *   4. otherwise the wallet itself.
 * A declaration can only be trusted downwards: a provider that names its real operator helps owners; one that hides
 * it is a Sybil, which no label stops (the registry bond and reputation are the defence there).
 *
 * When the market cannot meet the rule (testnet: one operator), placement still places, and the pin carries the risk
 * in plain words until new cohorts appear and the keeper moves the excess shards to them.
 */

/** Cohort labels: short, printable, case-insensitive. */
const LABEL = /^[a-z0-9][a-z0-9._-]{0,47}$/;

export const HOT_LIST_COHORT = 'hot-list';

export function cohortLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  return LABEL.test(s) ? s : null;
}

/** The most shards of a file one cohort may hold: m, so losing any one cohort leaves at least k. */
export function maxPerCohort(layout: { readonly k: number; readonly m: number }): number {
  return Math.max(1, layout.m);
}

/** The fewest cohorts a k + m file needs to meet the rule. */
export function cohortsNeeded(layout: { readonly k: number; readonly m: number }): number {
  return Math.ceil((layout.k + layout.m) / maxPerCohort(layout));
}

export interface CohortSources {
  /** The owner's map, wallet (any case) → label. */
  readonly pinned?: Readonly<Record<string, string>>;
  /** Wallets (any case) on the hand-pinned hot list. */
  readonly hotList?: readonly string[];
}

/** A provider's cohort: the owner's map, its own declaration, the hot list, or its wallet. */
export function cohortOf(p: { readonly address: string; readonly operator?: string | null }, src: CohortSources = {}): string {
  const a = p.address.toLowerCase();
  for (const [k, v] of Object.entries(src.pinned ?? {})) {
    const label = cohortLabel(v);
    if (k.toLowerCase() === a && label) return label;
  }
  const declared = cohortLabel(p.operator);
  if (declared) return declared;
  if (src.hotList?.some((h) => h.toLowerCase() === a)) return HOT_LIST_COHORT;
  return `wallet:${a}`;
}

export interface PlacedShard {
  readonly index: number;
  /** null: no provider holds the shard yet. */
  readonly cohort: string | null;
}

export interface CohortRisk {
  /** The most shards one cohort may hold (m). */
  readonly cap: number;
  /** Placed shards per cohort. */
  readonly counts: Readonly<Record<string, number>>;
  /** Distinct cohorts holding shards. */
  readonly cohorts: number;
  /** The cohort holding the most shards. */
  readonly worst: { readonly cohort: string; readonly count: number } | null;
  /** No cohort holds more than the cap. */
  readonly compliant: boolean;
  /** Losing one cohort loses the file: some cohort holds more than m shards. */
  readonly singleOperatorRisk: boolean;
  /** Shards to move so every cohort is within the cap: the fewest that can (count − cap per over-full cohort). */
  readonly excess: readonly number[];
}

/** How a file's placed shards spread over cohorts, and which shards to move to fix it. */
export function assessCohorts(shards: readonly PlacedShard[], layout: { readonly k: number; readonly m: number }): CohortRisk {
  const cap = maxPerCohort(layout);
  const byCohort = new Map<string, number[]>();
  for (const s of shards) {
    if (s.cohort === null) continue;
    const list = byCohort.get(s.cohort) ?? [];
    list.push(s.index);
    byCohort.set(s.cohort, list);
  }
  const counts: Record<string, number> = {};
  let worst: { cohort: string; count: number } | null = null;
  const excess: number[] = [];
  for (const [cohort, indices] of [...byCohort.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    counts[cohort] = indices.length;
    if (!worst || indices.length > worst.count) worst = { cohort, count: indices.length };
    // the highest indices move: parity shards before data shards, so a read keeps its fast path meanwhile
    if (indices.length > cap) excess.push(...[...indices].sort((a, b) => b - a).slice(0, indices.length - cap));
  }
  const compliant = excess.length === 0;
  // under-placed is its own risk: within the cap, but losing the fullest cohort still leaves fewer than k
  // shards, so the file cannot be rebuilt yet however evenly what is placed is spread
  const placed = Object.values(counts).reduce((n, c) => n + c, 0);
  const underPlaced = placed > 0 && placed < layout.k + layout.m && placed - (worst?.count ?? 0) < layout.k;
  return { cap, counts, cohorts: byCohort.size, worst, compliant, singleOperatorRisk: !compliant || underPlaced, excess: excess.sort((a, b) => a - b) };
}

/** One line for people: what the spread means for this file. */
export function cohortNote(risk: CohortRisk, layout: { readonly k: number; readonly m: number }): string {
  if (risk.cohorts === 0) return 'Not placed yet.';
  const placed = Object.values(risk.counts).reduce((n, c) => n + c, 0);
  if (risk.compliant && placed < layout.k + layout.m && placed - (risk.worst?.count ?? 0) < layout.k) {
    return `Only ${placed} of ${layout.k + layout.m} shards placed so far: losing one operator would not leave enough to rebuild it yet.`;
  }
  if (risk.compliant) return `Spread over ${risk.cohorts} operator${risk.cohorts === 1 ? '' : 's'}: losing any one of them leaves enough to rebuild it.`;
  return `Single-operator risk: ${risk.worst!.count} of ${layout.k + layout.m} shards are run by one operator, so losing that operator would lose the file. `
    + `It moves to other operators as they join (needs ${cohortsNeeded(layout)}).`;
}
