/**
 * Pinning tiers: how a file is kept on the network's storage nodes, and what it costs (docs/PINNING.md).
 *
 *   local  your own devices and your own node; free, nothing leaves your machines.
 *   cold   erasure-coded across independent providers (any k of k + m shards rebuild the file); cheapest, minutes to
 *          restore because shards are fetched from several machines; the per-TB-month price anchor.
 *   hot    three full copies on SSD providers of the pinned hot list (distinct machines), challenged every 6 hours; served
 *          at the speed of one provider, and the tier agents read from (under the person's grant).
 *
 * Both paid tiers are StorageEscrow deals: the owner escrows price × epochs per shard, the provider earns an epoch's
 * pay only for a verified possession proof (drand-chosen segments), and two missed epochs fail the deal and refund the
 * rest. Providers hold ciphertext only, padded to size classes; they never see names, types or keys.
 *
 * Prices are set in US dollars per TiB-month of the person's data and converted to token units at a stated token
 * price, so a quote means the same thing on testnet (tDRIVE at a nominal price) and on mainnet.
 */

export type PinTier = 'local' | 'cold' | 'hot';

export interface TierSpec {
  readonly tier: PinTier;
  readonly label: string;
  /** What the person pays per TiB of their data per 30-day month, redundancy included; 0 = free. */
  readonly usdPerTiBMonth: number;
  /** Escrow epoch length in seconds (how often providers must prove possession). */
  readonly epochSeconds: number;
  /** Segments challenged per epoch (2–64). */
  readonly challenges: number;
  /** Only providers on the pinned hot list (SSD) may hold hot shards. */
  readonly ssdOnly: boolean;
  /** One line for the picker. */
  readonly summary: string;
}

export const MONTH_SECONDS = 30 * 24 * 3600;
const TiB = 1024 ** 4;
const GiB = 1024 ** 3;

export const PIN_TIERS: Readonly<Record<PinTier, TierSpec>> = Object.freeze({
  local: {
    tier: 'local', label: 'Local', usdPerTiBMonth: 0, epochSeconds: 0, challenges: 0, ssdOnly: false,
    summary: 'On your devices and your own node. Free; nothing leaves your machines.',
  },
  cold: {
    tier: 'cold', label: 'Cold', usdPerTiBMonth: 3.69, epochSeconds: 43_200, challenges: 16, ssdOnly: false,
    summary: 'Erasure-coded across independent nodes. Cheapest; restores in minutes.',
  },
  hot: {
    tier: 'hot', label: 'Hot', usdPerTiBMonth: 11.07, epochSeconds: 21_600, challenges: 16, ssdOnly: true,
    summary: 'Three copies on SSD nodes, proven every 6 hours. Fast to read, and ready for your agents.',
  },
});

export class PinError extends Error {
  constructor(message: string) { super(message); this.name = 'PinError'; }
}

/**
 * The erasure layout a tier uses for a file of `blocks` encrypted blocks. Hot keeps three full copies (k = 1, m = 2:
 * any one shard is the whole file). Cold spreads up to 10 data shards with 40% parity (at least 2), so a small file
 * is not split across fourteen 1-GiB minimum deals.
 */
export function tierLayout(tier: Exclude<PinTier, 'local'>, blocks: number): { k: number; m: number } {
  if (tier !== 'hot' && tier !== 'cold') throw new PinError('unknown pin tier');
  if (!Number.isSafeInteger(blocks) || blocks < 1) throw new PinError('a file has at least one block');
  if (tier === 'hot') return { k: 1, m: 2 };
  const k = Math.min(10, blocks);
  return { k, m: Math.max(2, Math.ceil(k * 0.4)) };
}

export interface PinQuote {
  readonly tier: PinTier;
  readonly k: number;
  readonly m: number;
  /** Deals opened: one per shard, each with a distinct provider. */
  readonly shards: number;
  /** GiB billed per shard (deals are priced per whole GiB, at least 1). */
  readonly billedGiBPerShard: number;
  readonly epochs: number;
  readonly epochSeconds: number;
  readonly challenges: number;
  /** Decimals of the payment token the base units below are in (tUSDC 6, tDRIVE 18). */
  readonly decimals: number;
  /** Token base units (10^-decimals of a token) per GiB per epoch offered to each provider. */
  readonly pricePerGiBEpoch: bigint;
  /** Everything escrowed up front, in token base units: shards × billed GiB × price × epochs. */
  readonly totalTokens: bigint;
  /** The same in US dollars at `tokenUsd`. */
  readonly totalUsd: number;
  /** What the person's data alone would cost at the list price (no 1-GiB minimum), per month. */
  readonly listUsdPerMonth: number;
  /** Per month as actually billed (the 1-GiB-per-shard minimum included). */
  readonly billedUsdPerMonth: number;
}

/**
 * Whole tokens → base units of a token with `decimals`, rounded to the nearest and never below 1 (a deal of 0 pays
 * nothing). Exact
 * to 12 fractional digits: the amount is first scaled to pico-tokens as an integer, then moved to the
 * token's own scale in bigint, so 6- and 18-decimal tokens get the same price in tokens.
 */
export function tokenBaseUnits(tokens: number, decimals: number): bigint {
  if (!Number.isFinite(tokens) || tokens < 0) throw new PinError('a price must be a positive number of tokens');
  const pico = BigInt(Math.round(tokens * 1e12));
  const units = decimals >= 12 ? pico * 10n ** BigInt(decimals - 12) : (pico + 10n ** BigInt(12 - decimals) / 2n) / 10n ** BigInt(12 - decimals);
  return units > 0n ? units : 1n;
}

/** Base units → whole tokens (a float, for display and dollar estimates only; deals use the bigint). */
export const baseUnitsToTokens = (units: bigint, decimals: number): number => Number(units) / 10 ** decimals;

/** Base units as a trimmed decimal string in whole tokens, exact (no float): 1081054n at 6 decimals → "1.081054". */
export function formatTokenUnits(units: bigint, decimals: number): string {
  const neg = units < 0n;
  const v = neg ? -units : units;
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  const frac = decimals > 0 ? (v % base).toString().padStart(decimals, '0').replace(/0+$/, '') : '';
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

/**
 * A price quote for keeping `bytes` of ciphertext (in `blocks` blocks) for `months` 30-day months at `tokenUsd` per
 * token. Each provider is paid for its shard: a hot copy is the whole file, a cold shard about 1/k of it.
 */
export function quotePin(opts: { tier: PinTier; bytes: number; blocks: number; months: number; tokenUsd: number; decimals?: number }): PinQuote {
  if (opts.tier !== 'local' && opts.tier !== 'cold' && opts.tier !== 'hot') throw new PinError('unknown pin tier');
  const spec = PIN_TIERS[opts.tier];
  const decimals = opts.decimals ?? 18;
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 36) throw new PinError('the payment token reports an impossible number of decimals');
  if (!Number.isFinite(opts.bytes) || opts.bytes <= 0) throw new PinError('nothing to pin');
  if (!Number.isFinite(opts.months) || opts.months <= 0 || opts.months > 120) throw new PinError('pin for 1 to 120 months');
  if (opts.tier === 'local') {
    return {
      tier: 'local', k: 1, m: 0, shards: 0, billedGiBPerShard: 0, epochs: 0, epochSeconds: 0, challenges: 0, decimals,
      pricePerGiBEpoch: 0n, totalTokens: 0n, totalUsd: 0, listUsdPerMonth: 0, billedUsdPerMonth: 0,
    };
  }
  if (!Number.isFinite(opts.tokenUsd) || opts.tokenUsd <= 0) throw new PinError('a token price is needed to quote');
  const { k, m } = tierLayout(opts.tier, opts.blocks);
  const shards = k + m;
  // Each shard holds ceil(blocks / k) blocks' worth of the file: bytes / k, rounded up to whole GiB (at least 1).
  const shardBytes = Math.ceil(opts.bytes / k);
  const billedGiBPerShard = Math.max(1, Math.ceil(shardBytes / GiB));
  // The person's list price covers the redundancy: per shard-GiB, providers share it in proportion to what they hold.
  const usdPerShardGiBMonth = (spec.usdPerTiBMonth / (TiB / GiB)) * (k / shards);
  const epochs = Math.ceil((opts.months * MONTH_SECONDS) / spec.epochSeconds);
  const usdPerShardGiBEpoch = usdPerShardGiBMonth * (spec.epochSeconds / MONTH_SECONDS);
  const pricePerGiBEpoch = tokenBaseUnits(usdPerShardGiBEpoch / opts.tokenUsd, decimals);
  const totalTokens = pricePerGiBEpoch * BigInt(billedGiBPerShard) * BigInt(shards) * BigInt(epochs);
  const totalUsd = baseUnitsToTokens(totalTokens, decimals) * opts.tokenUsd;
  const listUsdPerMonth = (opts.bytes / TiB) * spec.usdPerTiBMonth;
  const billedUsdPerMonth = usdPerShardGiBMonth * billedGiBPerShard * shards;
  return {
    tier: opts.tier, k, m, shards, billedGiBPerShard, epochs, epochSeconds: spec.epochSeconds, challenges: spec.challenges, decimals,
    pricePerGiBEpoch, totalTokens, totalUsd, listUsdPerMonth, billedUsdPerMonth,
  };
}

/** The providers allowed to hold a tier's shards: hot = the pinned SSD list; cold = anyone listed (null). */
export function tierProviders(tier: PinTier, hotList: readonly string[]): readonly string[] | null {
  if (tier !== 'hot' && tier !== 'cold' && tier !== 'local') throw new PinError('unknown pin tier');
  if (tier !== 'hot') return null;
  const list = hotList.map((a) => a.toLowerCase()).filter((a) => /^0x[0-9a-f]{40}$/.test(a));
  if (list.length < 3) throw new PinError('hot pinning needs at least three SSD providers on the pinned list');
  return list;
}
