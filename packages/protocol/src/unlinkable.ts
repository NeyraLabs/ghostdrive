/**
 * Unlinkable pins (docs/PINNING.md, "Unlinkable pins"): what a chain observer can no longer read from a pin.
 *
 *   fresh wallets   every deal is opened and paid from its own wallet, m/369'/1'/i' from the owner's key — never from
 *                   the owner's main wallet, so `DealCreated.owner` names a one-time address
 *   denominations   deal wallets are topped up in fixed amounts (1 / 10 / 100 / 1000 tokens, a fixed sliver of ETH),
 *                   ahead of need and after a random delay, from a pool kept ready before any pin asks for one
 *   buckets         a deal's segment count is padded up to a bucket (64 KiB, 1 MiB, 16 MiB, 256 MiB, then ×2) and its
 *                   term rounded up to 1 / 3 / 6 / 12 months, so size and length no longer single a file out
 *   spread          the deals of one pin open minutes to hours apart, not in one block
 *
 * Still visible, and said so to the owner: the funding graph (top-ups come from the main wallet). Per-deal whitening of the shard bytes is a separate module.
 */

import { SEGMENT_SIZE } from './storageProof.js';

// ── fresh wallets ────────────────────────────────────────────────────────────────────────────────────────────────

/** BIP-32 path of deal wallet `i`. Hardened at every level: a leaked child key never exposes its siblings. */
export function dealWalletPath(i: number): `m/${string}` {
  if (!Number.isSafeInteger(i) || i < 0 || i >= 2 ** 31) throw new RangeError(`deal wallet index ${i} out of range`);
  return `m/369'/1'/${i}'`;
}

/** Domain separation for the deal wallets' master seed (HMAC key; the owner key is the message). */
export const DEAL_WALLET_SEED_LABEL = 'ghostdrive/deal-wallets/v1';

// ── denominations ────────────────────────────────────────────────────────────────────────────────────────────────

/** Token top-ups, in whole tokens: the only amounts a deal wallet ever receives from the owner. */
export const TOKEN_DENOMINATIONS = [1, 10, 100, 1000] as const;
/** ETH top-up for gas, in wei (0.00002 ETH: about ten deals' worth of transactions on Base). */
export const ETH_TOPUP_WEI = 20_000_000_000_000n;

/**
 * The fixed top-ups that cover `required` base units of a token with `decimals`: the smallest single denomination
 * that covers it, else as many of the largest as needed. Every element is one of TOKEN_DENOMINATIONS × 10^decimals.
 */
export function topUpsFor(required: bigint, decimals: number): bigint[] {
  if (required <= 0n) return [];
  const unit = 10n ** BigInt(decimals);
  const ladder = TOKEN_DENOMINATIONS.map((d) => BigInt(d) * unit);
  const one = ladder.find((d) => d >= required);
  if (one !== undefined) return [one];
  const top = ladder[ladder.length - 1]!;
  return Array.from({ length: Number((required + top - 1n) / top) }, () => top);
}

/** Whether `amount` is one of the fixed token denominations. */
export const isDenomination = (amount: bigint, decimals: number): boolean =>
  TOKEN_DENOMINATIONS.some((d) => BigInt(d) * 10n ** BigInt(decimals) === amount);

// ── buckets ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** Segment-count buckets: 64 KiB, 1 MiB, 16 MiB, 256 MiB of 1 KiB segments; above that, doubling. */
export const SEGMENT_BUCKETS = [64, 1024, 16_384, 262_144] as const;

/** The bucket a deal of `segments` segments is padded up to. */
export function bucketSegments(segments: number): number {
  if (!Number.isSafeInteger(segments) || segments < 1) throw new RangeError(`segment count ${segments} out of range`);
  const b = SEGMENT_BUCKETS.find((x) => x >= segments);
  if (b !== undefined) return b;
  let x: number = SEGMENT_BUCKETS[SEGMENT_BUCKETS.length - 1]!;
  while (x < segments) x *= 2;
  return x;
}

/** Zero bytes appended after a shard's blocks so its storage tree has exactly `bucketSegments` segments. */
export function paddingBytes(segments: number): number {
  return (bucketSegments(segments) - segments) * SEGMENT_SIZE;
}

/**
 * Challenges for a padded deal. A challenge picks a segment uniformly from the whole padded tree, and the padding is
 * zeros a provider can regenerate, so only the real share r = real / padded segments says anything about the data. A
 * provider that dropped a share δ of the real segments passes c challenges with probability (1 − δr)^c ≈ e^(−cδr); with
 * c = base / r that is e^(−base·δ), the same as an unpadded deal of `base` challenges. The escrow allows at most 64
 * (StorageEscrow.MAX_CHALLENGES), so a shard under a quarter real is checked as if by 64·r: the table in
 * docs/PINNING.md › Proof frequency shows it. No contract change: challenges are a per-deal parameter.
 */
export function challengesForShard(base: number, realSegments: number, paddedSegments: number): number {
  if (realSegments <= 0 || paddedSegments <= realSegments) return base;
  return Math.min(64, Math.max(base, Math.ceil((base * paddedSegments) / realSegments)));
}

/** Terms a pin may run for, in 30-day months. */
export const TERM_BUCKETS_MONTHS = [1, 3, 6, 12] as const;

/** A requested term rounded up to a bucket; beyond a year, whole years. */
export function bucketMonths(months: number): number {
  if (!Number.isFinite(months) || months <= 0) throw new RangeError(`term ${months} out of range`);
  const b = TERM_BUCKETS_MONTHS.find((x) => x >= months);
  return b ?? Math.ceil(months / 12) * 12;
}

// ── spread ───────────────────────────────────────────────────────────────────────────────────────────────────────

export interface Window { readonly minMs: number; readonly maxMs: number }

/** Between two deals of one pin. */
export const DEAL_SPREAD: Window = { minMs: 10 * 60_000, maxMs: 120 * 60_000 };
/** Between a repair's need and its deal: short, a lost shard should not wait hours. */
export const REPAIR_SPREAD: Window = { minMs: 60_000, maxMs: 10 * 60_000 };
/** From scheduling a deal wallet's top-up to sending it. */
export const FUNDING_DELAY: Window = { minMs: 3_600_000, maxMs: 48 * 3_600_000 };
/** Dev and test networks: the same shape in seconds. */
export const DEV_WINDOW: Window = { minMs: 1_000, maxMs: 5_000 };

/** A uniform delay in the window. */
export function delayIn(w: Window, rand: () => number): number {
  // A NaN window or draw would schedule at NaN (never due, or due at once under setTimeout), and a draw outside
  // [0, 1] lands outside the window the spread promises; refuse both instead of silently breaking the spread.
  if (!Number.isFinite(w.minMs) || !Number.isFinite(w.maxMs) || w.minMs < 0 || w.maxMs < w.minMs) {
    throw new RangeError('window must be finite and non-negative, with max at least min');
  }
  const r = rand();
  if (!Number.isFinite(r) || r < 0 || r > 1) throw new RangeError('rand must return a number in [0, 1]');
  return Math.round(w.minMs + r * (w.maxMs - w.minMs));
}
