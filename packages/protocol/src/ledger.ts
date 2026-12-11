/**
 * Shadow reward ledger: off-chain, no token, no settlement. It turns verified receipts into a
 * provisional allocation that anyone can recompute, and it never pays a contribution twice.
 *
 *   r_i = B × K_i / Σ_j K_j,   K_i = c_i · q_i² · n_i · u_i · √(1 + r_i)
 *
 * c is 1 only when a receipt chain verifies and reaches E4 in a mode GhostDrive can witness (never external). q is
 * the quality score as a fraction, n the novelty, u the measured utility and r the
 * non-duplicate corroboration count, all integers in parts per million; a zero quality, novelty or utility earns
 * nothing. Quality enters squared, so a mediocre contribution's weight falls faster than its score. Amounts are
 * integers (BigInt), split by largest remainder so the batch sums to the budget exactly. A batch is provisional until
 * its challenge window closes; a dispute quarantines the contribution and the batch must be recomputed without it.
 * Registration stipends are a separate budget and are not modelled here.
 */

import { verifyReceiptChain, type EvidenceReceipt } from './receiptChain.js';
import { hashOf } from './signed.js';
import { merkleRoot } from './merkle.js';
import { STORAGE_COUNT, storageCommitment, storageWeight, verifyStorageReceipt, type StorageReceipt } from './storageService.js';

export class LedgerError extends Error {
  override readonly name = 'LedgerError';
}

export const PPM = 1_000_000n;
/**
 * Bumped whenever the formula or its caps change; a batch names the policy it was computed under. Version 3: the
 * weight is quality squared, novelty, utility, √(1 + corroboration)); the cap holds per
 * payout account (water-filled); operators come from a pinned allow list; receipts must climb E2→E5 in order.
 */
export const REWARD_POLICY = {
  version: 3, formula: 'B*c*q^2*n*u*sqrt(1+r)/sum', unit: 'integer', split: 'largest-remainder', utilityCapPpm: 10_000_000, corroborationCapPpm: 100_000_000,
  cap: 'per-account, water-filled', capScale: '2^40',
};

export interface Score {
  /** LEAN score as a fraction of 100 (85 → 850,000). */
  readonly qualityPpm: bigint;
  /** Measured utility (lower confidence bound of the held-out effect), capped. */
  readonly utilityPpm: bigint;
  /** Semantic novelty against the rights-cleared corpus and the public distribution; 1.0 when not measured. */
  readonly noveltyPpm?: bigint;
  /** Independent, non-duplicate corroborations, as a count in ppm (2 corroborations → 2,000,000); 0 when none. */
  readonly corroborationPpm?: bigint;
}

/** Integer square root (floor). */
export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new LedgerError('isqrt of a negative');
  if (n < 2n) return n;
  let x = BigInt(Math.floor(Math.sqrt(Number(n))));
  while (x * x > n) x -= 1n;
  while ((x + 1n) * (x + 1n) <= n) x += 1n;
  return x;
}

/** K_i in ppm: q² · n · u · √(1 + r), every factor in ppm. */
export function knowledgeWeight(s: Score): bigint {
  const n = s.noveltyPpm ?? PPM;
  const r = s.corroborationPpm ?? 0n;
  const root = isqrt((PPM + r) * PPM); // √(1 + r) in ppm
  return (s.qualityPpm * s.qualityPpm * n * s.utilityPpm * root) / (PPM * PPM * PPM * PPM);
}

export interface Allocation {
  readonly commitment: string;
  readonly amount: bigint;
  /** The weight the split used: the contribution's own weight, or its capped weight when the cap is on. */
  readonly weight: bigint;
}

export type BatchStatus = 'provisional' | 'final';

export interface RewardBatch {
  readonly epoch: number;
  /** What the batch allocates: the requested budget, or less when the per-account cap applies. */
  readonly budget: bigint;
  /** The budget the epoch offered; `requested − budget` goes back to the carry. */
  readonly requested: bigint;
  readonly sumAllocations: bigint;
  readonly eligibleRoot: string;
  readonly policyHash: string;
  readonly challengeEnd: number;
  readonly allocations: readonly Allocation[];
  status: BatchStatus;
}

export interface Dispute {
  readonly commitment: string;
  readonly reason: string;
  readonly at: number;
  resolved: 'open' | 'upheld' | 'rejected';
}

/** Splits `budget` by `weights` with the largest-remainder method; the parts sum to the budget exactly. */
export function splitBudget(budget: bigint, weights: readonly bigint[]): bigint[] {
  const total = weights.reduce((a, b) => a + b, 0n);
  if (budget < 0n) throw new LedgerError('budget must not be negative');
  if (total === 0n) return weights.map(() => 0n);
  const parts = weights.map((w) => (budget * w) / total);
  let left = budget - parts.reduce((a, b) => a + b, 0n);
  const order = weights
    .map((w, i) => ({ i, rem: (budget * w) % total }))
    .sort((a, b) => (a.rem === b.rem ? a.i - b.i : a.rem > b.rem ? -1 : 1));
  for (const { i, rem } of order) {
    if (left === 0n) break;
    if (rem === 0n && weights[i] === 0n) continue;
    parts[i] = (parts[i] as bigint) + 1n; left -= 1n;
  }
  return parts;
}

/**
 * The budget a batch may use so that no single weight receives more than `capBps` of the budget, by shrinking the
 * whole batch. Kept for callers that cap shares without accounts; the epoch runner uses `cappedWeights`, which caps
 * per account and hands the excess to everyone else.
 */
export function cappedBudget(budget: bigint, weights: readonly bigint[], capBps: number): bigint {
  if (capBps <= 0 || weights.length === 0) return budget;
  if (capBps > 10_000 || !Number.isInteger(capBps)) throw new LedgerError('cap is in whole basis points, at most 10000');
  const total = weights.reduce((a, b) => a + b, 0n);
  const max = weights.reduce((a, b) => (b > a ? b : a), 0n);
  if (max === 0n) return budget;
  const perAccount = (budget * BigInt(capBps)) / 10_000n;
  if (perAccount <= 1n) return 0n;
  const limit = ((perAccount - 1n) * total) / max;
  return limit < budget ? limit : budget;
}

/** Capped weights are shares of 2^40: fine enough that rounding costs under a millionth of a DRIVE, small enough for UInt64. */
export const CAP_SCALE = 1n << 40n;

export interface CappedSplit {
  /** What the batch allocates (≤ budget); the rest goes back to the carry. */
  readonly budget: bigint;
  /** Weight per contribution, in shares of CAP_SCALE; 0 for a contribution whose share rounds away (it stays eligible). */
  readonly weights: readonly bigint[];
}

/**
 * The per-account cap by water-filling: no payout account gets more than `capBps` of the budget, however many
 * contributions it holds, and what a capped account cannot take goes to the accounts under the cap, in proportion.
 * Only when every account is capped (fewer accounts than 10⁴ / capBps) does part of the budget stay in the vault.
 *
 * The result is a set of weights (shares of 2^40) and a batch budget for the ordinary largest-remainder split, so the
 * reward proof (budget × weight / total, ±1 wei) is unchanged. Each capped account's share keeps a margin of
 * ⌈(k + 1) · 2^40 / B⌉ units for its k contributions, which covers every rounding step, so after the split each account
 * holds at most ⌊B · capBps / 10⁴⌋ wei.
 */
export function cappedWeights(budget: bigint, weights: readonly bigint[], accounts: readonly string[], capBps: number): CappedSplit {
  if (capBps <= 0) return { budget, weights };
  if (capBps > 10_000 || !Number.isInteger(capBps)) throw new LedgerError('cap is in whole basis points, at most 10000');
  if (accounts.length !== weights.length) throw new LedgerError('one account per weight');
  if (budget <= 0n || weights.length === 0) return { budget: 0n, weights: weights.map(() => 0n) };
  const byAccount = new Map<string, { w: bigint; k: bigint }>();
  weights.forEach((w, i) => {
    if (w <= 0n) return;
    const a = accounts[i] as string;
    const cur = byAccount.get(a) ?? { w: 0n, k: 0n };
    byAccount.set(a, { w: cur.w + w, k: cur.k + 1n });
  });
  const capUnits = (CAP_SCALE * BigInt(capBps)) / 10_000n;
  const ceil = (x: bigint, y: bigint): bigint => (x + y - 1n) / y;
  const target = new Map<string, bigint>();
  for (const [a, { k }] of byAccount) {
    const t = capUnits - ceil((k + 1n) * CAP_SCALE, budget);
    target.set(a, t > 0n ? t : 0n);
  }
  const capped = new Set<string>();
  for (;;) {
    let used = 0n;
    for (const a of capped) used += target.get(a) as bigint;
    const free = CAP_SCALE > used ? CAP_SCALE - used : 0n;
    let wFree = 0n;
    for (const [a, { w }] of byAccount) if (!capped.has(a)) wFree += w;
    let changed = false;
    for (const [a, { w }] of byAccount) {
      if (capped.has(a)) continue;
      if (wFree > 0n && (free * w) / wFree > (target.get(a) as bigint)) { capped.add(a); changed = true; }
    }
    if (changed) continue;
    const out = weights.map((w, i) => {
      if (w <= 0n) return 0n;
      const a = accounts[i] as string;
      const acc = byAccount.get(a) as { w: bigint };
      return capped.has(a) ? ((target.get(a) as bigint) * w) / acc.w : (free * w) / wFree;
    });
    const total = out.reduce((x, y) => x + y, 0n);
    return { budget: (budget * total) / CAP_SCALE, weights: out };
  }
}

/** Largest share any one payout account holds in a set of allocations, in wei. */
export function largestAccountShare(allocations: readonly Allocation[], accountOf: (commitment: string) => string): bigint {
  const by = new Map<string, bigint>();
  for (const x of allocations) by.set(accountOf(x.commitment), (by.get(accountOf(x.commitment)) ?? 0n) + x.amount);
  return [...by.values()].reduce((a, b) => (b > a ? b : a), 0n);
}

export interface LedgerOptions {
  /**
   * Ghost IDs allowed to sign operator receipt chains (compute and evaluation), from the pinned operator list
   * (a list the operator keeps). Without it the ledger is open, which tests and the pilot use; the epoch runner
   * refuses an open ledger.
   */
  readonly operators?: Iterable<string>;
  /**
   * When each contribution's grant was revoked (commitment → revoked_at, from signed revocations). A job that started
   * after the revocation used the contribution without consent: that use earns nothing and is recorded as a dispute
   * against the operator. Uses before the revocation keep their receipts and their reward.
   */
  readonly revokedAt?: ReadonlyMap<string, number>;
  /** `chainId:escrow` pairs whose EpochProven events count for storage (a list the operator keeps). */
  readonly escrows?: Iterable<string>;
}

/** The Proof-of-Utility pools. A knowledge or compute contribution sits in `compute`; a storage epoch in `storage`. */
export type UtilityPool = 'storage' | 'compute' | 'retrieval';

export class RewardLedger {
  /** commitment → highest verified level and the job that applied it. */
  private readonly used = new Map<string, { job: string }>();
  /** Measured services (storage epochs proven on chain): commitment → pool and weight. They need no score. */
  private readonly services = new Map<string, { pool: UtilityPool; weight: bigint; payout: string }>();
  /** Per provider: the deals whose epochs count here, at most STORAGE_COUNT.maxDealsPerProvider. */
  private readonly providerDeals = new Map<string, Set<string>>();
  /** Escrows whose proofs count; null when the ledger is open. */
  private readonly escrows: ReadonlySet<string> | null;
  /** Contributions whose chain reached E5 (utility estimated) for the job that applied them. */
  private readonly evaluated = new Set<string>();
  /** The pinned operator list, or null for an open ledger. */
  readonly operators: ReadonlySet<string> | null;

  constructor(opts: LedgerOptions = {}) {
    this.operators = opts.operators ? new Set(opts.operators) : null;
    this.escrows = opts.escrows ? new Set([...opts.escrows].map((e) => e.toLowerCase())) : null;
    this.revokedAt = opts.revokedAt ?? new Map();
  }
  private readonly revokedAt: ReadonlyMap<string, number>;
  private readonly scores = new Map<string, Score>();
  private readonly paid = new Set<string>();
  private readonly claimed = new Set<string>();
  private readonly disputeList: Dispute[] = [];
  /** Handed-out dispute copies → the ledger's own dispute, so `resolve` can find it without sharing it. */
  private readonly disputeCopies = new WeakMap<Dispute, Dispute>();

  /** The disputes so far: copies, so mutating one cannot quarantine a contribution or lift a quarantine. */
  get disputes(): readonly Dispute[] {
    return this.disputeList.map((d) => { const copy = { ...d }; this.disputeCopies.set(copy, d); return copy; });
  }
  /** Jobs that used a contribution after its grant was revoked: evidence against the operator, never a reward. */
  readonly consentViolations: { commitment: string; operator: string; job: string; startedAt: number; revokedAt: number }[] = [];
  readonly batches = new Map<number, RewardBatch>();

  /** Records which contributions a verified chain shows as applied (E4+) in a witnessable mode. Returns how many. */
  async ingest(receipts: readonly EvidenceReceipt[], signer: string): Promise<number> {
    if (this.operators && !this.operators.has(signer)) {
      throw new LedgerError(`signer ${signer.slice(0, 16)}… is not on the operator list: its receipts earn nothing`);
    }
    const report = await verifyReceiptChain(receipts, signer);
    if (!report.ok) throw new LedgerError(`receipt chain does not verify: ${report.problems[0] ?? 'unknown'}`);
    let n = 0;
    const startOf = new Map<string, number>();
    for (const r of receipts) if (r.body.event_type === 'job_started') startOf.set(`${r.body.contribution_commitment}|${r.body.job_id ?? ''}`, r.body.timestamp_start);
    for (const r of receipts) {
      if (r.body.processing_mode === 'external') continue;
      const c = r.body.contribution_commitment;
      const revoked = this.revokedAt.get(c);
      const started = startOf.get(`${c}|${r.body.job_id ?? ''}`);
      if (revoked !== undefined && started !== undefined && started >= revoked && (r.body.event_type === 'applied' || r.body.event_type === 'evaluated')) {
        if (r.body.event_type === 'applied') this.consentViolations.push({ commitment: c, operator: signer, job: r.body.job_id ?? '', startedAt: started, revokedAt: revoked });
        continue;
      }
      if (r.body.event_type === 'applied' && !this.used.has(c)) { this.used.set(c, { job: r.body.job_id ?? '' }); n += 1; }
      if (r.body.event_type === 'evaluated' && this.used.get(c)?.job === (r.body.job_id ?? '')) this.evaluated.add(c);
    }
    return n;
  }

  /**
   * Records storage epochs proven on chain, as signed by a pinned operator. Returns how many are new. Throws on a
   * receipt from an unlisted signer or escrow, or one that does not verify; the caller checks each tx against the chain.
   */
  async ingestStorage(receipts: readonly StorageReceipt[]): Promise<number> {
    let n = 0;
    for (const r of receipts) {
      if (this.operators && !this.operators.has(r.signer)) throw new LedgerError(`storage receipt signer ${r.signer.slice(0, 16)}… is not on the operator list`);
      await verifyStorageReceipt(r);
      const key = `${r.body.chain_id}:${r.body.escrow}`;
      if (this.escrows && !this.escrows.has(key)) throw new LedgerError(`escrow ${key} is not on the escrow list`);
      const c = await storageCommitment(r.body);
      if (this.services.has(c)) continue;
      // a provider's deals count up to a cap: many declared-size deals cannot take the pool
      const provider = r.body.provider.toLowerCase();
      const deals = this.providerDeals.get(provider) ?? new Set<string>();
      const deal = `${key}:${r.body.deal_id}`;
      if (!deals.has(deal) && deals.size >= STORAGE_COUNT.maxDealsPerProvider) continue;
      deals.add(deal);
      this.providerDeals.set(provider, deals);
      this.services.set(c, { pool: 'storage', weight: storageWeight(r.body), payout: r.body.provider });
      n += 1;
    }
    return n;
  }

  /** The pool a commitment's reward comes from. */
  poolOf(commitment: string): UtilityPool {
    return this.services.get(commitment)?.pool ?? 'compute';
  }

  /** The payout account a service receipt names (storage: the provider's wallet), or undefined for contributions. */
  payoutOf(commitment: string): string | undefined {
    return this.services.get(commitment)?.payout;
  }

  /** Whether a contribution's chain reached E5 for the job that applied it. */
  isEvaluated(commitment: string): boolean {
    return this.evaluated.has(commitment);
  }

  setScore(commitment: string, s: Score): void {
    if (s.qualityPpm < 0n || s.qualityPpm > PPM) throw new LedgerError('quality must be between 0 and 1');
    if (s.utilityPpm < 0n || s.utilityPpm > BigInt(REWARD_POLICY.utilityCapPpm)) throw new LedgerError('utility is capped');
    if (s.noveltyPpm !== undefined && (s.noveltyPpm < 0n || s.noveltyPpm > PPM)) throw new LedgerError('novelty must be between 0 and 1');
    if (s.corroborationPpm !== undefined && (s.corroborationPpm < 0n || s.corroborationPpm > BigInt(REWARD_POLICY.corroborationCapPpm))) throw new LedgerError('corroboration is capped');
    // With a pinned operator list, utility is only what an E5 evaluation measured: no receipt, no utility.
    if (this.operators && s.utilityPpm > 0n && !this.evaluated.has(commitment)) {
      throw new LedgerError(`utility for ${commitment.slice(0, 12)} has no E5 evaluation receipt behind it`);
    }
    this.scores.set(commitment, s);
  }

  private quarantined(commitment: string): boolean {
    return this.disputeList.some((d) => d.commitment === commitment && d.resolved !== 'rejected');
  }

  private weightOf(commitment: string): bigint {
    const svc = this.services.get(commitment);
    if (svc) return this.paid.has(commitment) || this.quarantined(commitment) ? 0n : svc.weight;
    const s = this.scores.get(commitment);
    if (!this.used.has(commitment) || !s || this.paid.has(commitment) || this.quarantined(commitment)) return 0n;
    return knowledgeWeight(s);
  }

  /** Eligible contributions for the next batch, sorted. */
  eligible(): string[] {
    return [...this.used.keys(), ...this.services.keys()].filter((k) => this.weightOf(k) > 0n).sort();
  }

  /**
   * Marks contributions as paid without a final batch here: the epoch runner keeps the paid list between days,
   * because day n+1 is computed while day n's root is still in its challenge window.
   */
  markPaid(commitments: Iterable<string>): void {
    for (const c of commitments) this.paid.add(c);
  }

  /** The weight each eligible contribution has right now (what verifyBatch and the reward proof need). */
  weights(): Map<string, bigint> {
    return new Map(this.eligible().map((k) => [k, this.weightOf(k)]));
  }

  /**
   * Splits `budget` over the eligible contributions. With `capBps` on, `accountOf` names each contribution's payout
   * account and the cap holds per account (`cappedWeights`); without `accountOf` each contribution counts as its own
   * account. Contributions whose capped share rounds to nothing stay eligible for a later day.
   */
  async computeBatch(
    epoch: number, budget: bigint, now: number, challengeMs: number, capBps = 0, accountOf?: (commitment: string) => string,
    pools?: Readonly<Record<UtilityPool, number>>,
  ): Promise<RewardBatch> {
    if (this.batches.get(epoch)?.status === 'final') throw new LedgerError('epoch is already final');
    const eligible = this.eligible();
    // With pools, each pool's share of the budget goes only to its own entries; an empty pool's share is not spent
    // (it stays in the vault as carry). Without pools, one pool as before.
    const groups: [bigint, string[]][] = pools ? poolBudgets(budget, pools).map(([pool, b]) => [b, eligible.filter((k) => this.poolOf(k) === pool)]) : [[budget, eligible]];
    const allocations: Allocation[] = [];
    let used = 0n;
    for (const [poolBudget, all] of groups) {
      if (all.length === 0 || poolBudget === 0n) continue;
      const raw = all.map((k) => this.weightOf(k));
      const split = cappedWeights(poolBudget, raw, all.map((k) => (accountOf ? accountOf(k) : k)), capBps);
      const ids = all.filter((_, i) => (split.weights[i] as bigint) > 0n);
      const weights = split.weights.filter((w) => w > 0n);
      const poolUsed = ids.length ? split.budget : 0n;
      const amounts = splitBudget(poolUsed, weights);
      used += poolUsed;
      ids.forEach((commitment, i) => allocations.push({ commitment, amount: amounts[i] as bigint, weight: weights[i] as bigint }));
    }
    allocations.sort((a, b) => (a.commitment < b.commitment ? -1 : 1));
    const batch: RewardBatch = {
      epoch, budget: used, requested: budget, sumAllocations: allocations.reduce((a, b) => a + b.amount, 0n),
      eligibleRoot: await merkleRoot(allocations.map((a) => a.commitment)),
      policyHash: await this.policyHash(), challengeEnd: now + challengeMs, allocations, status: 'provisional',
    };
    this.batches.set(epoch, batch);
    return batch;
  }

  /** The policy a batch was computed under, including the operator list it trusted. */
  async policyHash(): Promise<string> {
    return hashOf({ ...REWARD_POLICY, operators: this.operators ? [...this.operators].sort() : null });
  }

  dispute(commitment: string, reason: string, now: number): Dispute {
    if (!this.used.has(commitment)) throw new LedgerError('unknown contribution');
    const d: Dispute = { commitment, reason, at: now, resolved: 'open' };
    this.disputeList.push(d);
    const copy = { ...d };
    this.disputeCopies.set(copy, d);
    return copy;
  }

  resolve(d: Dispute, outcome: 'upheld' | 'rejected'): void {
    const own = this.disputeCopies.get(d);
    if (!own) throw new LedgerError('unknown dispute');
    if (own.resolved !== 'open') throw new LedgerError('dispute is already resolved');
    own.resolved = outcome;
    d.resolved = outcome;
  }

  /** Final only after the window, and only if nothing in the batch is disputed. Marks its contributions as paid. */
  finalize(epoch: number, now: number): RewardBatch {
    const b = this.batches.get(epoch);
    if (!b) throw new LedgerError('no such batch');
    if (b.status === 'final') return b;
    if (now < b.challengeEnd) throw new LedgerError('challenge window is still open');
    if (b.allocations.some((a) => this.quarantined(a.commitment))) throw new LedgerError('a disputed contribution is in this batch: recompute it');
    b.status = 'final';
    for (const a of b.allocations) this.paid.add(a.commitment);
    return b;
  }

  /** One claim per contribution, from a final batch. The nullifier is the pair, so a replay is refused. */
  async claim(epoch: number, commitment: string): Promise<bigint> {
    const b = this.batches.get(epoch);
    if (!b || b.status !== 'final') throw new LedgerError('batch is not final');
    const a = b.allocations.find((x) => x.commitment === commitment);
    if (!a) throw new LedgerError('not in this batch');
    const nullifier = await hashOf({ epoch, commitment });
    if (this.claimed.has(nullifier)) throw new LedgerError('already claimed');
    this.claimed.add(nullifier);
    return a.amount;
  }
}

/** The weights a batch was split by, for `verifyBatch` and the reward proof. */
/** Splits a budget over the pools by basis points (the rounding remainder to the first pool listed); sum must be 10,000. */
export function poolBudgets(budget: bigint, pools: Readonly<Record<UtilityPool, number>>): [UtilityPool, bigint][] {
  const entries = (Object.entries(pools) as [UtilityPool, number][]).filter(([, bps]) => bps > 0);
  const total = entries.reduce((s, [, bps]) => s + bps, 0);
  if (total !== 10_000) throw new LedgerError('pool shares must sum to 10,000 bps');
  const out = entries.map(([p, bps]) => [p, (budget * BigInt(bps)) / 10_000n] as [UtilityPool, bigint]);
  const rest = budget - out.reduce((s, [, b]) => s + b, 0n);
  if (out[0]) out[0][1] += rest;
  return out;
}

export const batchWeights = (b: RewardBatch): Map<string, bigint> => new Map(b.allocations.map((a) => [a.commitment, a.weight]));

/**
 * Independent recomputation: conservation, no duplicates, no negatives, consistent root. Throws on the first failure.
 * `weights` are the ones the split used (`batchWeights`); recompute capped weights with `cappedWeights` to check the cap.
 */
export async function verifyBatch(b: RewardBatch, weights: ReadonlyMap<string, bigint>): Promise<void> {
  const ids = b.allocations.map((a) => a.commitment);
  if (new Set(ids).size !== ids.length) throw new LedgerError('duplicate commitment in batch');
  if (b.allocations.some((a) => a.amount < 0n)) throw new LedgerError('negative allocation');
  const sum = b.allocations.reduce((a, x) => a + x.amount, 0n);
  if (sum !== b.sumAllocations) throw new LedgerError('declared sum does not match allocations');
  if (b.allocations.length > 0 && sum !== b.budget) throw new LedgerError('budget is not conserved');
  if (b.eligibleRoot !== await merkleRoot([...ids].sort())) throw new LedgerError('eligible root does not match allocations');
  const expected = splitBudget(b.budget, [...ids].sort().map((k) => weights.get(k) ?? 0n));
  [...ids].sort().forEach((k, i) => {
    const got = b.allocations.find((a) => a.commitment === k)?.amount;
    if (got !== expected[i]) throw new LedgerError(`allocation for ${k.slice(0, 8)} differs from the recomputation`);
  });
}
