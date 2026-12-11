/**
 * Pins: a file kept on the network's storage nodes in a tier (docs/PINNING.md). A pin is an owner.json set made with
 * the tier's layout and terms; the daemon's ShardKeeper then opens, offers and keeps one StorageEscrow deal per shard,
 * exactly as for `ghostdrive store`. Unpinning stops placing and replacing shards; the open deals run out.
 */

import { blocksOf, bucketMonths, cohortNote, cohortOf, planErasure, quotePin, tierLayout, tierProviders, PIN_TIERS, type PinQuote } from '@ghostdrive/protocol';
import { createPublicClient, http } from 'viem';
import { mutateOwnerConfig, readOwnerConfig, setId, type OwnerConfig, type StoredSet } from './owner.js';
import { cohortRiskOf } from './replacement.js';
import { pinHealth, readProbeState } from './retrievalProber.js';
import { readTokenMeta, tokenUsdFor, type TokenMeta, type TokenReader } from './tokenMeta.js';

export interface PinBlockstore {
  get(cid: string): Promise<Uint8Array | undefined>;
  put(cid: string, bytes: Uint8Array): Promise<void>;
}

export class PinRequestError extends Error {
  constructor(message: string, readonly status = 400) { super(message); this.name = 'PinRequestError'; }
}

/**
 * The term `ghostdrive pin --months <n>` asks for, as decimal text: whole 30-day months, 1 to 120
 * (quotePin's range). Number() alone read `0xC` as 12 and let `2.5` through to be bucketed up to a
 * billed 3 months, and a term outside the range only failed after the repo, the file's blocks and a
 * chain read of the payment token.
 */
export function pinMonths(months: string): number {
  if (!/^\d+$/.test(months) || Number(months) < 1 || Number(months) > 120) {
    throw new PinRequestError('--months is a whole number of months, 1 to 120');
  }
  return Number(months);
}


async function ownerOrThrow(repoPath: string): Promise<OwnerConfig> {
  const cfg = await readOwnerConfig(repoPath);
  if (!cfg?.rpcUrl) throw new PinRequestError('this node is not set up to pay for storage: run `ghostdrive owner setup`', 409);
  return cfg;
}

async function fileBlocks(store: PinBlockstore, cap: string): Promise<Uint8Array[]> {
  let cids: string[];
  try { cids = await blocksOf(store as never, cap); } catch (err) {
    throw new PinRequestError(`cannot read this file's blocks on this node: ${err instanceof Error ? err.message : String(err)}`, 404);
  }
  return Promise.all(cids.map(async (cid) => {
    const b = await store.get(cid);
    if (!b) throw new PinRequestError(`block ${cid} is not on this node yet (turn on backup, or open the file once)`, 404);
    return b;
  }));
}

export interface PinQuoteRequest { readonly cap: string; readonly tier: 'cold' | 'hot'; readonly months: number }

export type PinQuoteWithToken = PinQuote & { readonly tokenUsd: number; readonly symbol: string };

/** The payment token as the chain reports it; `reader` replaces the owner's RPC in tests. */
async function paymentToken(cfg: OwnerConfig, reader?: TokenReader): Promise<TokenMeta> {
  try {
    return await readTokenMeta(reader ?? createPublicClient({ transport: http(cfg.rpcUrl) }), cfg.token);
  } catch (err) {
    throw new PinRequestError(`cannot read the payment token ${cfg.token} on ${cfg.rpcUrl}: ${err instanceof Error ? err.message : String(err)}`, 502);
  }
}

/**
 * Prices are in the payment token's own base units: its decimals come from the chain, its dollar price from
 * owner.json `tokenUsd` or a known symbol (tUSDC = $1); a token nobody priced is refused, not guessed.
 */
export async function quoteForCap(repoPath: string, store: PinBlockstore, r: PinQuoteRequest, reader?: TokenReader): Promise<PinQuoteWithToken> {
  const cfg = await ownerOrThrow(repoPath);
  const blocks = await fileBlocks(store, r.cap);
  const bytes = blocks.reduce((n, b) => n + b.length, 0);
  const meta = await paymentToken(cfg, reader);
  const tokenUsd = tokenUsdFor(meta, cfg.tokenUsd);
  if (tokenUsd === null) throw new PinRequestError(`the price of ${meta.symbol} is not known: run \`ghostdrive owner setup --token-usd <usd>\``, 409);
  try {
    if (r.tier === 'hot') tierProviders('hot', cfg.hotProviders ?? []);
    // unlinkable pins run for a bucketed term (1 / 3 / 6 / 12 months): the deal's length no longer singles it out
    const months = cfg.unlinkable === false ? r.months : bucketMonths(r.months);
    return { ...quotePin({ tier: r.tier, bytes, blocks: blocks.length, months, tokenUsd, decimals: meta.decimals }), tokenUsd, symbol: meta.symbol };
  } catch (err) {
    throw new PinRequestError(err instanceof Error ? err.message : String(err));
  }
}

/**
 * A shorter proof epoch for rehearsals on a test chain only (GHOSTDRIVE_TEST_EPOCH_SECONDS, 60–3600): a missed proof then
 * fails a deal in minutes instead of hours, so failure and repair can be watched live. Ignored on any other chain; the
 * number of epochs stays the quote's, so such a pin lasts epochs × the short epoch.
 */
export function testEpochSeconds(rpcUrl: string, env: NodeJS.ProcessEnv = process.env): number | undefined {
  const n = Number(env.GHOSTDRIVE_TEST_EPOCH_SECONDS);
  if (!Number.isInteger(n) || n < 60 || n > 3600) return undefined;
  return isTestChainRpc(rpcUrl) ? n : undefined;
}

/** A test chain's RPC (a Sepolia, Filecoin Calibration or a local node): the only place rehearsal overrides apply. */
export function isTestChainRpc(rpcUrl: string): boolean {
  return /sepolia|calibration|127\.0\.0\.1|localhost/i.test(rpcUrl);
}

/**
 * A repair delegate may pick a replacement provider on the same IP subnet as the others (GHOSTDRIVE_REPAIR_LAN=1), as
 * an owner set up with `--lan` may: a local rehearsal can run every test provider on one machine. Ignored on any other chain.
 */
export function repairAllowsSameSubnet(rpcUrl: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GHOSTDRIVE_REPAIR_LAN === '1' && isTestChainRpc(rpcUrl);
}

/**
 * Creates the pin (an owner.json set); the running daemon's keeper picks it up within a minute. Unique replicas
 * (protocol replicas.ts: every deal stores its own whitened copy) are on by default for the hot tier, where the copies
 * would otherwise be the same bytes; a cold pin can ask for them. A pin of the same file with the other kind is a new
 * set: re-pinning a hot file made before unique replicas upgrades it (unpin the old one when the new one is placed).
 */
export async function createPin(
  repoPath: string, store: PinBlockstore, r: PinQuoteRequest & { readonly name: string; readonly uniqueReplicas?: boolean },
  reader?: TokenReader,
): Promise<{ id: string; quote: PinQuoteWithToken; already: boolean; repriced?: boolean }> {
  const cfg = await ownerOrThrow(repoPath);
  const quote = await quoteForCap(repoPath, store, r, reader);
  const blocks = await fileBlocks(store, r.cap);
  const { k, m } = tierLayout(r.tier, blocks.length);
  const plan = await planErasure(blocks, k, m);
  for (const [cid, bytes] of plan.parityBlocks) await store.put(cid, bytes);
  const unique = r.uniqueReplicas ?? r.tier === 'hot';
  const id = setId(plan.layout, unique);
  const spec = PIN_TIERS[r.tier];
  const terms = {
    epochs: BigInt(quote.epochs), epochBlocks: BigInt(testEpochSeconds(cfg.rpcUrl) ?? spec.epochSeconds), pricePerGiBEpoch: quote.pricePerGiBEpoch,
    stake: 0n, challenges: spec.challenges, token: cfg.token, decimals: quote.decimals,
  };
  // The decision and the write on owner.json as it is now, under the lock: a daemon or another pin that wrote since the
  // read above is kept (cfg is used only for the chain settings the terms were computed from).
  const done = await mutateOwnerConfig(repoPath, (now) => {
    if (!now) throw new PinRequestError('this node is not set up to pay for storage: run `ghostdrive owner setup`', 409);
    const existing = now.sets.find((x) => x.id === id);
    if (existing) {
      // A pin with no deal opened yet takes the new price: this is how a pin priced in the wrong units is fixed (nothing
      // was paid). A pin with deals keeps its terms; those deals were opened on them.
      // A reprice fixes units, not the schedule: a pin made with 1 h × 32 keeps its epoch and challenges, its price per
      // epoch scaled to that epoch's length so the same months cost the same.
      const kept = keptSchedule(existing.terms, terms);
      const priced = existing.terms.decimals ?? 18;
      if (existing.deals.some((d) => d.dealId !== null) || (priced === quote.decimals && existing.terms.pricePerGiBEpoch === kept.pricePerGiBEpoch)) {
        return null;
      }
      Object.assign(existing, { terms: kept });
      return { cfg: now, out: 'repriced' as const };
    }
    const allow = tierProviders(r.tier, now.hotProviders ?? []);
    const set: StoredSet = {
      id, name: r.name.slice(0, 120) || id, createdAt: new Date().toISOString(), layout: plan.layout, tier: r.tier,
      ...(now.unlinkable === false ? {} : { unlinkable: true }),
      ...(allow ? { allowProviders: [...allow] } : {}),
      ...(unique ? { uniqueReplicas: 1 as const } : {}),
      terms,
      deals: plan.placement.map((_, index) => ({ index, dealId: null, provider: null })),
    };
    now.sets.push(set);
    return { cfg: now, out: 'added' as const };
  });
  if (done === 'repriced') return { id, quote, already: true, repriced: true };
  return { id, quote, already: done !== 'added' };
}

/** New terms on an older set's schedule: its epoch length and challenges, the price and epochs rescaled to that epoch. */
export function keptSchedule(old: StoredSet['terms'], next: StoredSet['terms']): StoredSet['terms'] {
  if (old.epochBlocks === next.epochBlocks && old.challenges === next.challenges) return next;
  const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
  return {
    ...next, epochBlocks: old.epochBlocks, challenges: old.challenges,
    pricePerGiBEpoch: ceilDiv(next.pricePerGiBEpoch * old.epochBlocks, next.epochBlocks),
    epochs: ceilDiv(next.epochs * next.epochBlocks, old.epochBlocks),
  };
}

export interface PinSummary {
  readonly id: string;
  readonly name: string;
  readonly tier: 'cold' | 'hot' | 'custom';
  readonly createdAt: string;
  readonly k: number;
  readonly m: number;
  readonly shards: number;
  /** Shards with a deal opened (status is read on chain by the keeper; this is the owner's record). */
  readonly placed: number;
  readonly paused: boolean;
  readonly epochs: string;
  readonly epochSeconds: string;
  readonly deals: readonly { index: number; deal: string | null; provider: string | null; region: string | null; operator: string | null }[];
  /** How the placed shards spread over operators (protocol cohorts.ts). */
  readonly operators: {
    /** Most shards one operator may hold (m). */
    readonly cap: number;
    readonly distinct: number;
    /** Losing one operator would lose the file. */
    readonly singleOperatorRisk: boolean;
    readonly note: string;
  };
  /** Retrieval probes (retrievalProber.ts): when a shard last read back whole, and from how many providers today. */
  readonly health: { readonly verifiedAt: number | null; readonly providersOk: number; readonly providersProbed: number };
  /** Unlinkable pin (fresh deal wallets): its placed deals were opened from one-time wallets, never the main wallet. */
  readonly unlinkable: boolean;
  /** Delegated repair (repair.ts): until when delegates keep the pin repaired while the owner is away; null without a budget. */
  readonly repair: { readonly until: number; readonly delegates: number; readonly exited: boolean; readonly handedTo: number } | null;
}

/** The owner's sources for operator cohorts: their own map and the hand-pinned hot list. */
export const cohortSources = (cfg: Pick<OwnerConfig, 'cohorts' | 'hotProviders'> | null) => ({
  ...(cfg?.cohorts ? { pinned: cfg.cohorts } : {}), ...(cfg?.hotProviders ? { hotList: cfg.hotProviders } : {}),
});

export async function listPins(repoPath: string): Promise<PinSummary[]> {
  const cfg = await readOwnerConfig(repoPath);
  const sources = cohortSources(cfg);
  const probes = await readProbeState(repoPath);
  return (cfg?.sets ?? []).map((s) => {
    const risk = cohortRiskOf(s, sources);
    return {
      id: s.id, name: s.name, tier: s.tier ?? 'custom', createdAt: s.createdAt, k: s.layout.k, m: s.layout.m,
      shards: s.deals.length, placed: s.deals.filter((d) => d.dealId !== null).length, paused: s.paused === true,
      epochs: String(s.terms.epochs), epochSeconds: String(s.terms.epochBlocks),
      deals: s.deals.map((d) => ({
        index: d.index, deal: d.dealId === null ? null : String(d.dealId), provider: d.provider?.address ?? null, region: d.provider?.region ?? null,
        operator: d.provider ? cohortOf(d.provider, sources) : null,
      })),
      operators: { cap: risk.cap, distinct: risk.cohorts, singleOperatorRisk: risk.singleOperatorRisk, note: cohortNote(risk, s.layout) },
      health: pinHealth(probes, s.id),
      unlinkable: s.unlinkable === true,
      repair: s.repair ? { until: s.repair.expiresAt * 1000, delegates: s.repair.delegates.length, exited: s.repair.exited === true, handedTo: s.repair.sentTo?.length ?? 0 } : null,
    };
  });
}

export async function unpin(repoPath: string, id: string): Promise<{ id: string; paused: true }> {
  await mutateOwnerConfig(repoPath, (cfg) => {
    if (!cfg?.rpcUrl) throw new PinRequestError('this node is not set up to pay for storage: run `ghostdrive owner setup`', 409);
    const set = cfg.sets.find((s) => s.id === id);
    if (!set) throw new PinRequestError('no such pin', 404);
    set.paused = true;
    return { cfg, out: undefined };
  });
  return { id, paused: true };
}
