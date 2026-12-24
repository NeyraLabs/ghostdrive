/**
 * Shard keeper: the data owner's side of erasure-coded storage. It keeps every shard of a file under an active
 * StorageEscrow deal, so durability survives providers that disappear for good.
 *
 * Each pass, for every shard:
 *   0. a shard with no deal yet (a file just handed to `ghostdrive store`) is placed the same way a lost one is replaced;
 *   1. finished epochs nobody settled are settled (anyone may; two missed epochs fail the deal and refund the owner);
 *   2. a Failed deal costs its provider part of its ProviderRegistry bond (slash: the bounty goes to the keeper's
 *      wallet as the caller and the rest of the slashed bond is burnt; the owner is compensated by the escrow's refund of the
 *      failed deal, not by the slash), and is replaced: a new provider is chosen from ProviderRegistry by escrow reputation, independent of
 *      the providers still holding the other shards; the shard is rebuilt from those providers (any k shards
 *      suffice); a deal with the same terms is opened and offered (/ghostdrive/deal-offer/1.0.0);
 *      Before any transaction the candidate's endpoint must prove it is run by the listed wallet (endpointProof.ts),
 *      so a listing that squats on someone else's node costs nothing;
 *   3. if the provider refuses or does not answer, the unaccepted deal is cancelled (escrow refunded) and the next
 *      candidate is tried.
 *
 * Operator cohorts (protocol cohorts.ts): a file of k + m shards keeps at most m with one operator, so losing a whole
 * operator still leaves k. Placement fills new operators first; when the market is too thin it still places and the
 * set carries the risk (`cohortRisk`, a 'cohort-risk' event). With `rebalance`, once every shard is placed the keeper
 * moves one excess shard per pass (at most one an hour per file) to an operator under the cap: a new deal for the old
 * deal's remaining epochs. Escrow has no early exit, so the old deal runs to its end and both are paid meanwhile; the
 * overlap is the price of the move, never more than the old deal's remaining term.
 *
 * The keeper only spends the owner's escrow on deals a provider verified and accepted; a refused offer costs gas only.
 */

import type { Account, Address, Chain, PublicClient, Transport, WalletClient } from 'viem';
import { parseEventLogs } from 'viem';
import type { Libp2p } from '@libp2p/interface';
import {
  DEAL_SPREAD, ErasureBlockstore, REPAIR_SPREAD, ReplicaBlockstore, SEGMENT_SIZE, StorageTree, assessCohorts, bucketSegments, cohortLabel, cohortNote, cohortOf,
  challengesForShard, delayIn, maxPerCohort, newReplicaNonce, paddingBytes, replicaDealKey, shardBlocks, whitenShard, type Blockstore, type CohortRisk, type CohortSources,
  type ErasureLayout, type ReplicaRecord, type Window,
} from '@ghostdrive/protocol';
import { readListings, readReputation, reliability, selectProviders, type ProviderListing } from './market.js';
import { OfferNoReplyError, TEMPORARY_REFUSAL_MS, sendDealOffer, sendDealPreflight, type OfferReply } from './offers.js';
import { serialized } from './accountQueue.js';
import { verifyProviderEndpoint } from './endpointProof.js';
import { dealAmountProblem, readTokenBalance, readTokenMeta, tokenUsdFor } from './tokenMeta.js';

const ESCROW_ABI = [
  {
    type: 'function', name: 'deals', stateMutability: 'view', inputs: [{ name: '', type: 'uint256' }],
    outputs: [
      { name: 'owner', type: 'address' }, { name: 'provider', type: 'address' }, { name: 'token', type: 'address' },
      { name: 'root', type: 'bytes32' }, { name: 'segmentCount', type: 'uint64' }, { name: 'epochs', type: 'uint64' },
      { name: 'epochBlocks', type: 'uint64' }, { name: 'startBlock', type: 'uint64' }, { name: 'pricePerEpoch', type: 'uint128' },
      { name: 'stake', type: 'uint128' }, { name: 'settled', type: 'uint64' }, { name: 'provenCount', type: 'uint64' },
      { name: 'consecutiveMisses', type: 'uint8' }, { name: 'status', type: 'uint8' }, { name: 'challenges', type: 'uint8' },
    ],
  },
  { type: 'function', name: 'windowOf', stateMutability: 'view', inputs: [{ name: 'id', type: 'uint256' }, { name: 'epoch', type: 'uint64' }], outputs: [{ name: 'byTime', type: 'bool' }, { name: 'opensAfter', type: 'uint64' }, { name: 'closesAt', type: 'uint64' }] },
  { type: 'function', name: 'settle', stateMutability: 'nonpayable', inputs: [{ name: 'id', type: 'uint256' }, { name: 'maxEpochs', type: 'uint64' }], outputs: [] },
  { type: 'function', name: 'cancelDeal', stateMutability: 'nonpayable', inputs: [{ name: 'id', type: 'uint256' }], outputs: [] },
  { type: 'function', name: 'owed', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'withdraw', stateMutability: 'nonpayable', inputs: [{ type: 'address' }], outputs: [] },
  {
    type: 'function', name: 'createDeal', stateMutability: 'nonpayable',
    inputs: [
      { name: 'provider', type: 'address' }, { name: 'token', type: 'address' }, { name: 'root', type: 'bytes32' },
      { name: 'segmentCount', type: 'uint64' }, { name: 'epochs', type: 'uint64' }, { name: 'epochBlocks', type: 'uint64' },
      { name: 'pricePerEpoch', type: 'uint128' }, { name: 'stake', type: 'uint128' }, { name: 'challenges', type: 'uint8' },
    ],
    outputs: [{ name: 'id', type: 'uint256' }],
  },
  {
    type: 'event', name: 'DealCreated', inputs: [
      { name: 'id', type: 'uint256', indexed: true }, { name: 'owner', type: 'address', indexed: true },
      { name: 'provider', type: 'address', indexed: true }, { name: 'root', type: 'bytes32', indexed: false },
      { name: 'segmentCount', type: 'uint64', indexed: false },
    ],
  },
] as const;
const REGISTRY_ABI = [
  { type: 'function', name: 'slash', stateMutability: 'nonpayable', inputs: [{ name: 'provider', type: 'address' }, { name: 'dealId', type: 'uint256' }], outputs: [] },
  { type: 'function', name: 'slashedDeal', stateMutability: 'view', inputs: [{ name: '', type: 'uint256' }], outputs: [{ type: 'bool' }] },
] as const;
const ERC20_ABI = [
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
] as const;
const STATUS = { Open: 0, Active: 1, Failed: 2, Closed: 3, Cancelled: 4 } as const;
/** The soonest a provider is asked again after a refusal it calls temporary: each offer costs the owner createDeal + cancel gas. */
/** Keepers running in this process: the daemon's /v1/status tells `ghostdrive owner retry` whether one runs. */
const runningKeepers = new Set<object>();
export const keeperRunning = (): boolean => runningKeepers.size > 0;
export const MIN_RETRY_MS = 5 * 60_000;
/** The most deal wallets one provider may tie to one set by refusing offers it said yes to. */
export const MAX_WALLETS_PER_PROVIDER = 2;

/**
 * How long a provider that refused is not asked again: the full cooldown for a hard refusal; the provider's own
 * `retryAfterMs` for a temporary one, never past the cooldown and never under `minRetryMs` (a provider cannot make the
 * owner pay for an offer on every pass).
 */
export function refusalWait(cooldownMs: number, retryAfterMs: unknown, minRetryMs = MIN_RETRY_MS): number {
  if (typeof retryAfterMs !== 'number' || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return cooldownMs;
  return Math.min(cooldownMs, Math.max(minRetryMs, retryAfterMs));
}

export interface ShardDeal {
  /** null until the shard is first placed. */
  dealId: bigint | null;
  readonly index: number;
  provider: ProviderListing | null;
  /** The deal's whitened copy (protocol replicas.ts) when the set keeps unique replicas. */
  replica?: ReplicaRecord;
  /** The deal wallet (dealWallets.ts) that opened and pays the deal; absent for deals the main wallet opened. */
  wallet?: number;
  /** The deal was opened by a RepairVault repair (owned by the vault, not by this node's wallets). */
  vault?: boolean;
}

/** One erasure-coded file under deals: its layout and the deal currently holding each shard. */
export interface ShardSet {
  /** Stable id (owner.ts setId): a deal wallet never pays two deals of one id. */
  readonly id?: string;
  /** Unlinkable pins (protocol unlinkable.ts): deals from fresh deal wallets, segment count padded to a bucket. */
  readonly unlinkable?: boolean;
  readonly layout: ErasureLayout;
  readonly deals: ShardDeal[];
  /**
   * Terms for every deal of the set. The price per epoch of a deal is pricePerGiBEpoch × the shard size in GiB (rounded
   * up, at least 1), the rule providers check offers by; providers listing a higher price are not offered the shard.
   */
  readonly terms: {
    epochs: bigint; epochBlocks: bigint; pricePerGiBEpoch: bigint; stake: bigint; challenges: number; token: Address;
    /** Decimals of `token` the price was computed in (absent: 18, every set made before the field existed); see tokenMeta.ts. */
    decimals?: number;
  };
  /** Only these providers (lower-case wallets) may hold the set's shards: the hot tier's pinned SSD list. */
  readonly allowProviders?: readonly string[];
  /** Unpinned: deals still settle and run out, but no shard is placed or replaced any more. */
  readonly paused?: boolean;
  /**
   * Every deal stores its shard whitened with a key of its own (protocol replicas.ts), so no two deals hold the same
   * bytes. On by default for the hot tier; sets made before it keep plain shards until re-pinned.
   */
  readonly uniqueReplicas?: 1;
}

export interface KeeperEvent {
  readonly kind: 'settled' | 'failed' | 'retired' | 'slashed' | 'rebuilt' | 'offered' | 'placed' | 'replaced' | 'moved' | 'refused' | 'unreplaceable' | 'cohort-risk' | 'adopted' | 'waiting' | 'error';
  readonly index?: number;
  readonly dealId?: bigint;
  readonly detail: string;
}

/** The terms of one deal the keeper wants opened. */
export interface DealRequest {
  readonly set: ShardSet;
  readonly shard: ShardDeal;
  readonly provider: Address;
  readonly token: Address;
  readonly root: `0x${string}`;
  readonly segmentCount: bigint;
  readonly epochs: bigint;
  readonly epochBlocks: bigint;
  readonly pricePerEpoch: bigint;
  readonly stake: bigint;
  readonly challenges: number;
  /** Unique replicas: the nonce of the whitened copy this deal stores (published by a RepairVault repair). */
  readonly replicaNonce?: string;
}

/**
 * Who pays for a deal: the owner's wallet (the default), or a RepairVault budget a delegate spends while the owner is
 * away (repair.ts). `open` returns the new deal's id; `cancel` withdraws a deal its provider did not accept.
 */
export interface DealPayer {
  open(r: DealRequest): Promise<bigint>;
  cancel(dealId: bigint): Promise<void>;
}

/** A delegate's keeper (repair.ts): it only replaces failed shards, and only after the owner had its chance. */
export interface DelegateMode {
  /** How long after a shard's deal is first seen Failed this keeper waits before replacing it. */
  waitMs(set: ShardSet, shard: ShardDeal): number;
}

export interface ShardKeeperOptions {
  readonly publicClient: PublicClient;
  /** The data owner's wallet: pays replacement deals. */
  readonly walletClient: WalletClient<Transport, Chain | undefined, Account>;
  readonly escrow: Address;
  readonly registry: Address;
  readonly node: Libp2p;
  /** The swarm-backed store of the owner's node; lost shards are rebuilt through it. */
  readonly network: Blockstore;
  readonly sets: ShardSet[];
  readonly onEvent?: (e: KeeperEvent) => void;
  /** Candidates to try per failed shard before giving up for this pass. Default 3. */
  readonly attempts?: number;
  /** Test networks only: see SelectOptions.allowSameSubnet. */
  readonly allowSameSubnet?: boolean;
  /** The soonest a provider that called its refusal temporary is asked again (default MIN_RETRY_MS; tests shorten it). */
  readonly minRetryMs?: number;
  /** How long a provider that refused an offer or failed its endpoint proof is not asked again. Default one hour. */
  readonly refusalCooldownMs?: number;
  /** Check each candidate's endpoint is run by the listed wallet before opening a deal. Default true. */
  readonly verifyEndpoints?: boolean;
  /** Called after a shard gets a new deal, so the owner can persist the sets. */
  readonly onChange?: (set: ShardSet) => void | Promise<void>;
  /** Where operator cohorts come from (owner.json `cohorts`, the hot list); providers' own declarations are added. */
  readonly cohorts?: CohortSources;
  /** Move shards off an operator over the cap once others are available (see the header). Default false. */
  readonly rebalance?: boolean;
  /**
   * Operators never chosen for a deal (owner.json `excludeOperators`; default DEFAULT_EXCLUDED_OPERATORS, the test
   * providers): by the owner's map before any dial, by the provider's own declaration once its endpoint is proven. A
   * provider a pin allows by address (`allowProviders`) is never excluded: that is how the test owner uses them.
   */
  readonly excludeOperators?: readonly string[];
  /** Least time between two moves of one file's shards. Default one hour. */
  readonly rebalanceEveryMs?: number;
  /** The payment token's dollar price (owner.json tokenUsd); a known symbol's price otherwise (tokenMeta.ts). */
  readonly tokenUsd?: number;
  /** Most dollars one deal may escrow (owner.json maxDealUsd). Default DEFAULT_MAX_DEAL_USD. */
  readonly maxDealUsd?: number;
  /**
   * k_set of a set of unique replicas (protocol replicaSetKey: the owner's vault root and the set id), or null when
   * this node cannot derive it; such a set is then neither placed nor rebuilt here.
   */
  readonly replicaKey?: (set: ShardSet) => Uint8Array | null;
  /**
   * Fresh deal wallets for sets marked `unlinkable` (dealWallets.ts). Without it such sets wait: their deals are never
   * opened from the main wallet.
   */
  readonly dealWallets?: DealWallets;
  /** Between two deals of one unlinkable set (default DEAL_SPREAD, 10–120 min). */
  readonly spread?: Window;
  /** Between a lost shard of an unlinkable set and its replacement deal (default REPAIR_SPREAD, 1–10 min). */
  readonly repairSpread?: Window;
  readonly rand?: () => number;
  /**
   * Who pays for new deals through a RepairVault (a delegate, repair.ts). Default: the owner's wallet or, for an
   * unlinkable set, a fresh deal wallet (approve + createDeal, cancelDeal), after the amount check
   * against the token's decimals, the wallet and the owner's cap. A RepairVault payer is bounded by the vault instead.
   */
  readonly payer?: DealPayer;
  /**
   * Before replacing a failed shard: has someone else (the owner, a delegate through the RepairVault) already opened
   * a deal for it? The answer is adopted instead of paying twice.
   */
  readonly adopt?: (set: ShardSet, shard: ShardDeal) => Promise<{ dealId: bigint; provider: ProviderListing; replicaNonce?: string } | null>;
  /** Run as a delegate: no first placements, no moves, failed shards replaced only after `waitMs`. */
  readonly delegate?: DelegateMode;
  /** The refusal memory a previous run saved (owner.json `keeperMemory`). */
  readonly memory?: KeeperMemory;
  /** Saves the refusal memory whenever it changes (the daemon writes it to owner.json). */
  readonly saveMemory?: (memory: KeeperMemory) => Promise<void>;
  /** False once this node must not spend any more (owner.json moved to another escrow): every send is refused. */
  readonly canSpend?: () => boolean;
}

/** The keeper may not send transactions any more (see ShardKeeperOptions.canSpend). */
export class SpendingStoppedError extends Error {
  constructor() { super('not spending: owner setup moved the escrow; restart the daemon'); this.name = 'SpendingStoppedError'; }
}

/**
 * What the keeper remembers about refusals across restarts: provider (lower-case) → until when it is not asked again
 * (ms since the epoch), and `set|provider` → deal wallets that provider tied to that set by refusing after a yes.
 */
export interface KeeperMemory {
  readonly refusedUntil: Record<string, number>;
  /** `set|provider` → when each deal wallet was tied (ms); only the last WALLET_CAP_MS count. */
  readonly walletsSpent: Record<string, number[]>;
  /** `set|provider` → when each deal wallet was tied by any refusal after createDeal (temporary ones too). */
  readonly walletsTied?: Record<string, number[]>;
  /** Refused deals whose cancel did not go through: cancelled on a later pass, their wallet kept bound until then. */
  readonly pendingCancels?: readonly PendingCancel[];
  /** Deals a provider accepted after all while their shard already had a live deal: kept (settled) to their end. */
  readonly extraDeals?: readonly PendingCancel[];
  /** createDeal transactions whose receipt timed out: watched until they land or revert. */
  readonly pendingOrphans?: readonly PendingOrphan[];
}

/** A refused deal still Open on chain because its cancel failed (an RPC error, a timeout). */
export interface PendingCancel {
  readonly dealId: string;
  readonly setId: string;
  readonly index: number;
  readonly provider: string;
  /** The deal wallet that opened it; absent: the main wallet (or the RepairVault payer, `vault`). */
  readonly wallet?: number;
  readonly vault?: boolean;
  /** The whitened copy offered with it (unique replicas): adopted with the deal. */
  readonly replicaNonce?: string;
}

/**
 * A createDeal that was sent but whose receipt timed out (or whose log did not parse): the deal may
 * still mine later as an Open deal nobody offered, escrowing pricePerEpoch × epochs with no record.
 * Watched on every pass until the receipt reverts, a matching DealCreated log proves the deal (then
 * it joins pendingCancels: Open is cancelled, Active adopted/kept), or seven days pass with no log.
 */
export interface PendingOrphan {
  readonly root: string;
  /** The createDeal transaction hash, when the send returned one before the receipt timed out. */
  readonly hash?: string;
  readonly setId: string;
  readonly index: number;
  readonly provider: string;
  readonly wallet?: number;
  readonly replicaNonce?: string;
  /** When the createDeal was sent (ms since the epoch): the seven-day watch starts here. */
  readonly since: number;
}

/** The most deal wallets one provider may tie to one file in WALLET_CAP_MS by any refusal after createDeal. */
export const MAX_WALLETS_TIED = 3;
/** The operator that test providers announce: never chosen unless an owner opts in. */
export const TEST_OPERATOR = 'ghostdrive-test';
/** Operators a keeper never chooses unless its owner says otherwise. */
export const DEFAULT_EXCLUDED_OPERATORS: readonly string[] = [TEST_OPERATOR];

/** A gas refusal this soon after a preflight yes contradicts it (the answer was cached on the same balance): hard. */
export const PREFLIGHT_FRESH_MS = 15_000;
/** How long a deal wallet a provider tied to a file by refusing counts toward MAX_WALLETS_PER_PROVIDER. */
export const WALLET_CAP_MS = 24 * 3_600_000;

/** What the keeper needs from the deal wallet pool. */
export interface DealWallets {
  take(setId: string, need: bigint): Promise<{ index: number; client: WalletClient<Transport, Chain | undefined, Account> } | null>;
  client(index: number): WalletClient<Transport, Chain | undefined, Account>;
  /** Frees the wallet; with `dealId`, only when that deal is the one it is bound to. */
  release(index: number, dealId?: bigint): Promise<void>;
  /** The wallet's deal is being created on chain: it never pays a deal of that file again (older pools: absent). */
  commit?(index: number): Promise<void>;
  /** The wallet's deal was accepted: only that deal's end frees it. */
  bind?(index: number, dealId: bigint): Promise<void>;
  /** After an escrow move: every wallet withdraws its refunds; those still owed something are returned (older pools: absent). */
  reclaimAll?(): Promise<{ index: number; address: string; token: string; owed: bigint }[]>;
}

/** The CIDs a deal's provider stores, in commitment order: its whitened copy's, or the plain shard's. */
export function dealCids(set: Pick<ShardSet, 'layout'>, shard: Pick<ShardDeal, 'index' | 'replica'>): string[] {
  return shard.replica ? [...shard.replica.cids] : shardBlocks(set.layout, shard.index);
}

/** How a set's placed shards spread over operator cohorts. */
export function cohortRiskOf(set: ShardSet, sources?: CohortSources): CohortRisk {
  return assessCohorts(set.deals.map((d) => ({ index: d.index, cohort: d.provider ? cohortOf(d.provider, sources) : null })), set.layout);
}

export class ShardKeeper {
  readonly stats = { settled: 0, placed: 0, replaced: 0, moved: 0, refused: 0, slashed: 0 };

  private refusalCooldown(): number { return this.opts.refusalCooldownMs ?? 3_600_000; }

  /** Loads what a previous run saved; refusals already over are dropped. */
  private loadMemory(): void {
    const m = this.opts.memory;
    if (!m) return;
    const now = Date.now();
    for (const [a, until] of Object.entries(m.refusedUntil ?? {})) if (Number.isFinite(until) && until > now) this.refusedUntil.set(a.toLowerCase(), until);
    for (const [k, ts] of Object.entries(m.walletsSpent ?? {})) {
      const live = Array.isArray(ts) ? ts.filter((t) => Number.isFinite(t) && now - t < WALLET_CAP_MS) : [];
      if (live.length) this.walletsSpent.set(k.toLowerCase(), live);
    }
    for (const [k, ts] of Object.entries(m.walletsTied ?? {})) {
      const live = Array.isArray(ts) ? ts.filter((t) => Number.isFinite(t) && now - t < WALLET_CAP_MS) : [];
      if (live.length) this.walletsTied.set(k.toLowerCase(), live);
    }
    for (const c of m.pendingCancels ?? []) if (c && typeof c.dealId === 'string' && /^\d+$/.test(c.dealId)) this.pendingCancels.push(c);
    for (const c of m.extraDeals ?? []) if (c && typeof c.dealId === 'string' && /^\d+$/.test(c.dealId)) this.extraDeals.push(c);
    for (const o of m.pendingOrphans ?? []) if (o && typeof o.root === 'string' && /^0x[0-9a-fA-F]{64}$/.test(o.root) && Number.isFinite(o.since)) this.pendingOrphans.push(o);
  }

  /** The memory as it is saved: only refusals still waiting. */
  memory(now = Date.now()): KeeperMemory {
    const refusedUntil: Record<string, number> = {};
    for (const [a, until] of this.refusedUntil) if (until > now) refusedUntil[a] = until;
    const walletsSpent: Record<string, number[]> = {};
    for (const [k, ts] of this.walletsSpent) { const live = ts.filter((t) => now - t < WALLET_CAP_MS); if (live.length) walletsSpent[k] = live; }
    const walletsTied: Record<string, number[]> = {};
    for (const [k, ts] of this.walletsTied) { const live = ts.filter((t) => now - t < WALLET_CAP_MS); if (live.length) walletsTied[k] = live; }
    return {
      refusedUntil, walletsSpent, ...(Object.keys(walletsTied).length ? { walletsTied } : {}), ...(this.pendingCancels.length ? { pendingCancels: [...this.pendingCancels] } : {}),
      ...(this.extraDeals.length ? { extraDeals: [...this.extraDeals] } : {}), ...(this.pendingOrphans.length ? { pendingOrphans: [...this.pendingOrphans] } : {}),
    };
  }

  private saveMemory(): void {
    void this.opts.saveMemory?.(this.memory()).catch((err: unknown) => {
      this.emit({ kind: 'error', detail: `refusal memory not saved: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}` });
    });
  }

  private spentKey(set: ShardSet, provider: string): string {
    return `${set.id ?? set.layout.stripes[0]?.data[0] ?? 'set'}|${provider}`.toLowerCase();
  }
  /** Whether `provider` already tied MAX_WALLETS_PER_PROVIDER deal wallets to `set` by refusing after a yes. */
  private capped(set: ShardSet, provider: string, now = Date.now()): boolean {
    const key = this.spentKey(set, provider);
    const within = (m: Map<string, number[]>) => (m.get(key) ?? []).filter((t) => now - t < WALLET_CAP_MS).length;
    return within(this.walletsSpent) >= MAX_WALLETS_PER_PROVIDER || within(this.walletsTied) >= MAX_WALLETS_TIED;
  }

  /** Records a refusal; how long the provider is left alone is refusalWait's answer. */
  private noteRefusal(address: string, retryAfterMs?: number): number {
    const until = Date.now() + refusalWait(this.refusalCooldown(), retryAfterMs, this.opts.minRetryMs ?? MIN_RETRY_MS);
    this.refusedUntil.set(address.toLowerCase(), until);
    this.saveMemory();
    return until;
  }

  private lastClear = -Infinity;
  /**
   * Forgets every refusal (`ghostdrive owner retry`): every provider is asked again on the next pass. Returns how many
   * were still waiting, or null when the last clear was under a minute ago (each clear can cost a round of offers).
   */
  clearRefusals(now = Date.now()): number | null {
    if (now - this.lastClear < 60_000) return null;
    this.lastClear = now;
    let n = 0;
    for (const until of this.refusedUntil.values()) if (until > now) n++;
    this.refusedUntil.clear();
    this.walletsSpent.clear(); // `owner retry` gives capped providers their turn again too
    this.walletsTied.clear();
    this.saveMemory();
    return n;
  }
  private running = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  /**
   * Provider address → until when it is not asked again; shared by every shard and pass, so one refusal costs one round
   * of gas. A hard refusal waits the full cooldown; a provider that names a short retry (gas running low, a fetch that
   * timed out) is asked again after it, within the cooldown.
   */
  private readonly refusedUntil = new Map<string, number>();
  /**
   * Set + provider → deal wallets already tied to that set on chain by a deal this provider then refused. A provider
   * that keeps taking a preflight yes and refusing the offer would tie a fresh wallet each time: after
   * MAX_WALLETS_PER_PROVIDER within WALLET_CAP_MS it is not offered that set (saved in owner.json, so a restart keeps it;
   * `owner retry` clears it). Only what the provider did counts: a hard no, or silence after it took the offer.
   */
  private readonly walletsSpent = new Map<string, number[]>();
  private readonly walletsTied = new Map<string, number[]>();
  /** Operators providers declared over their proven endpoints (wallet → label), so an excluded one is not dialled again. */
  private readonly declared = new Map<string, string>();
  private readonly pendingCancels: PendingCancel[] = [];
  private readonly extraDeals: PendingCancel[] = [];
  private readonly pendingOrphans: PendingOrphan[] = [];
  /** Set → the last cohort note reported, so a risk is told once per change, not every pass. */
  private readonly riskTold = new Map<ShardSet, string>();
  /** Set → when one of its shards was last moved for the cohort rule. */
  private readonly movedAt = new Map<ShardSet, number>();
  /** Shards to move although their deal is still Active (retrieval probes keep failing): replaced on the next pass. */
  /** Shards to move off a provider whose reads keep failing, keyed to the deal that was failing (an intent for an
   *  older deal is void once the shard holds another one). */
  private readonly retiring = new Map<ShardDeal, bigint>();

  /** When each shard's deal was first seen Failed: slashed once, then adopted or (as a delegate) waited on. */
  private readonly failedSince = new Map<ShardDeal, number>();
  /** Unlinkable sets: no deal of the set opens before this time (the spread between its deals). */
  private readonly nextOpen = new Map<ShardSet, number>();
  /** Unlinkable sets: a lost shard's replacement is due at this time (the repair spread). */
  private readonly repairDue = new Map<ShardDeal, number>();

  constructor(private readonly opts: ShardKeeperOptions) { this.loadMemory(); }

  /**
   * Moves a shard to another provider on the next pass although its deal is still Active: its provider proves
   * storage on chain but keeps failing reads (retrievalProber.ts). The old deal runs to its end unslashed — the chain
   * has no evidence against it — and the old provider is not picked again for this shard.
   */
  retire(set: ShardSet, index: number): boolean {
    const shard = set.deals.find((d) => d.index === index);
    if (!shard || shard.dealId === null || set.paused) return false;
    this.retiring.set(shard, shard.dealId);
    return true;
  }

  /** The retire intent holds only while the shard still has the deal it was made for; a stale one is dropped. */
  private isRetiring(shard: ShardDeal): boolean {
    const id = this.retiring.get(shard);
    if (id === undefined) return false;
    if (id === shard.dealId) return true;
    this.retiring.delete(shard);
    return false;
  }

  private emit(e: KeeperEvent): void { this.opts.onEvent?.(e); }

  /** The wallet that acts for a deal: its deal wallet, or the main wallet for deals opened before deal wallets existed. */
  private walletOf(shard: ShardDeal): WalletClient<Transport, Chain | undefined, Account> {
    return shard.wallet !== undefined && this.opts.dealWallets ? this.opts.dealWallets.client(shard.wallet) : this.opts.walletClient;
  }

  /**
   * An unlinkable set waits out its spread; true when the deal may open now. A delegate's repair paid from a vault
   * budget does not: the budget id already ties its deals together on chain, so a spread would only slow a repair.
   */
  private due(set: ShardSet, shard: ShardDeal, first: boolean): boolean {
    if (!set.unlinkable || this.opts.payer) return true;
    const now = Date.now();
    const rand = this.opts.rand ?? Math.random;
    if (!first) {
      const at = this.repairDue.get(shard) ?? now + delayIn(this.opts.repairSpread ?? REPAIR_SPREAD, rand);
      this.repairDue.set(shard, at);
      if (now < at) return false;
    }
    return now >= (this.nextOpen.get(set) ?? 0);
  }

  /**
   * Finds an Open deal this wallet created for `root` (a createDeal whose receipt was lost) and cancels it, so the
   * escrow returns the money; true when nothing is left open, false when the chain could not tell.
   */
  private async findOrphanDeal(wallet: WalletClient<Transport, Chain | undefined, Account>, root: string): Promise<bigint | null> {
    const { publicClient, escrow } = this.opts;
    const head = await publicClient.getBlockNumber();
    const logs = await publicClient.getLogs({
      address: escrow, event: ESCROW_ABI.find((x) => x.type === 'event' && x.name === 'DealCreated') as never,
      args: { owner: wallet.account.address } as never, fromBlock: head > 5_000n ? head - 5_000n : 0n, toBlock: head,
    });
    for (const l of logs as unknown as { args: { id: bigint; root: string } }[]) {
      if (l.args.root.toLowerCase() === root.toLowerCase()) return l.args.id;
    }
    return null;
  }

  /**
   * Cancels an Open deal this wallet created for `root` (a createDeal whose receipt was lost). True
   * only when a matching DealCreated log proves what happened and nothing is left Open; no matching
   * log is NOT settled — the transaction may still be pending and mine later, so the caller records
   * a PendingOrphan and watches it instead of freeing the wallet and dropping the replica.
   */
  private async cancelOrphan(wallet: WalletClient<Transport, Chain | undefined, Account>, root: string, index: number): Promise<boolean> {
    const { escrow } = this.opts;
    try {
      const dealId = await this.findOrphanDeal(wallet, root);
      if (dealId === null) return false;
      const d = await this.readDeal(dealId);
      if (d[13] === STATUS.Open) await this.send(wallet, () => wallet.writeContract({ address: escrow, abi: ESCROW_ABI, functionName: 'cancelDeal', args: [dealId], chain: wallet.chain }), true);
      return true;
    } catch (err) {
      this.emit({ kind: 'error', index, detail: 'a createDeal of this shard may be open on chain; its deal could not be looked up or cancelled: ' + (err instanceof Error ? err.message.split('\n')[0] : String(err)) });
      return false;
    }
  }

  /**
   * Watched createDeals whose receipt timed out. A reverted receipt settles one (wallet freed); a
   * proven DealCreated log hands the deal to pendingCancels (Open is cancelled there, Active is
   * adopted or kept as an extra deal); still pending with no log stays watched, its wallet busy and
   * its shard unplaced, for seven days — after that the record is dropped with a loud error (a
   * transaction mining later than that would strand its escrow; no watch is infinite).
   */
  private async settlePendingOrphans(): Promise<void> {
    if (!this.pendingOrphans.length) return;
    const { publicClient } = this.opts;
    for (const o of [...this.pendingOrphans]) {
      const drop = async (release: boolean): Promise<void> => {
        const i = this.pendingOrphans.indexOf(o);
        if (i >= 0) this.pendingOrphans.splice(i, 1);
        this.saveMemory();
        if (release && o.wallet !== undefined) await this.opts.dealWallets?.release(o.wallet);
      };
      try {
        let dealId: bigint | null = null;
        if (o.hash) {
          try {
            const r = await publicClient.getTransactionReceipt({ hash: o.hash as never });
            if (r.status !== 'success') { await drop(true); continue; }
            const log = parseEventLogs({ abi: ESCROW_ABI, logs: r.logs, eventName: 'DealCreated' })[0];
            if (log) dealId = log.args.id;
          } catch { /* still pending, or the RPC cannot tell yet: the log scan below may prove it */ }
        }
        if (dealId === null) {
          const w = o.wallet !== undefined && this.opts.dealWallets ? this.opts.dealWallets.client(o.wallet) : this.opts.walletClient;
          dealId = await this.findOrphanDeal(w, o.root).catch(() => null);
        }
        if (dealId !== null) {
          if (!this.pendingCancels.some((c) => c.dealId === String(dealId))) {
            this.pendingCancels.push({
              dealId: String(dealId), setId: o.setId, index: o.index, provider: o.provider,
              ...(o.wallet !== undefined ? { wallet: o.wallet } : {}), ...(o.replicaNonce ? { replicaNonce: o.replicaNonce } : {}),
            });
          }
          this.emit({ kind: 'error', index: o.index, dealId, detail: 'a watched createDeal landed after its receipt timed out; cancelling or adopting it as a refused deal' });
          await drop(false); // pendingCancels owns the wallet from here
          continue;
        }
        if (Date.now() - o.since > 7 * 24 * 3_600_000) {
          this.emit({ kind: 'error', index: o.index, detail: 'a watched createDeal showed no receipt and no DealCreated log for seven days; dropping the watch — if it mines later its escrow is stranded in an Open deal' });
          await drop(true);
        }
      } catch (err) {
        this.emit({ kind: 'error', index: o.index, detail: 'pending orphan: ' + (err instanceof Error ? err.message.split('\n')[0] : String(err)) });
      }
    }
  }

  /** Throws when spending has stopped: checked right before every transaction, so a pass in flight stops there. */
  private mustSpend(): void {
    if (this.opts.canSpend && !this.opts.canSpend()) throw new SpendingStoppedError();
  }

  /**
   * Sends one transaction from `wallet` and waits for it, in that account's queue (accountQueue.ts): the main wallet's
   * deals, cancels, settles, slashes, refunds and the deal-wallet top-ups never race for one nonce.
   */
  private send(wallet: { account: { address: string } }, fn: () => Promise<`0x${string}`>, cleanup = false): Promise<`0x${string}`> {
    return serialized(wallet.account.address, async () => {
      // in the queue, right before the send: a move seen while it waited stops it here. A cleanup (cancelling this
      // node's own Open deal, withdrawing a refund) only gives money back, so it still goes after a move
      if (!cleanup) this.mustSpend();
      const hash = await fn();
      onHash?.(hash);
      const r = await this.opts.publicClient.waitForTransactionReceipt({ hash });
      if (r.status !== 'success') throw new Error(`transaction ${hash} reverted`);
      return hash;
    });
  }

  /**
   * Refused deals whose cancel failed on an earlier pass. An Open one is cancelled now (then its wallet is freed). One
   * that turned Active is adopted when its shard needs a deal (none yet, or a deal that failed or was cancelled), with
   * its whitened copy; when the shard has a live deal already it cannot be cancelled any more, so it is kept as an extra
   * deal (settled, slashed if it fails, its wallet bound) to its end. One that is closed, or never existed, is dropped.
   * A deal still Open on chain never frees its wallet; a RepairVault entry waits for a payer to cancel it.
   */
  private async settlePendingCancels(): Promise<void> {
    if (!this.pendingCancels.length) return;
    const { publicClient, escrow } = this.opts;
    for (const c of [...this.pendingCancels]) {
      const dealId = BigInt(c.dealId);
      const done = () => {
        const i = this.pendingCancels.indexOf(c);
        if (i >= 0) this.pendingCancels.splice(i, 1);
        this.saveMemory();
      };
      try {
        let d: Awaited<ReturnType<typeof this.readDeal>>;
        try { d = await this.readDeal(dealId); } catch { continue; } // read again next pass: no decision on a failed read
        const status = d[13];
        // a deal id past the escrow's count reads as zeros: nothing to cancel
        if (/^0x0{40}$/i.test(d[1])) { done(); continue; }
        // only a deal this node opened (its main wallet, the deal wallet named, the vault) is ever acted on
        if (!c.vault && !this.ownDeal(d[0], c.wallet)) {
          this.emit({ kind: 'error', index: c.index, dealId, detail: `pending cancel dropped: deal ${dealId} is owned by ${d[0]}, not this node` });
          done();
          continue;
        }
        if (status === STATUS.Open) {
          if (c.vault && !this.opts.payer) continue; // only the RepairVault's payer can cancel it: kept for when it is back
          try {
            if (c.vault) await this.opts.payer!.cancel(dealId); // a refund to the repair budget
            else {
              const w = c.wallet !== undefined && this.opts.dealWallets ? this.opts.dealWallets.client(c.wallet) : this.opts.walletClient;
              await this.send(w, () => w.writeContract({ address: escrow, abi: ESCROW_ABI, functionName: 'cancelDeal', args: [dealId], chain: w.chain }), true);
            }
          } catch (err) {
            this.emit({ kind: 'error', index: c.index, dealId, detail: `cancel of refused deal still failing, tried again next pass (${err instanceof Error ? err.message.split('\n')[0] : String(err)})` });
            continue;
          }
          if (c.wallet !== undefined) await this.opts.dealWallets?.release(c.wallet, dealId);
          this.emit({ kind: 'settled', index: c.index, dealId, detail: 'refused deal cancelled on a later pass' });
          done();
        } else if (status === STATUS.Active) {
          const set = this.opts.sets.find((x) => x.id === c.setId);
          const shard = set?.deals.find((x) => x.index === c.index);
          // adopted already (a crash between the write and dropping this entry): nothing more to do
          if (shard && shard.dealId === dealId) { done(); continue; }
          let vacant = !!shard && shard.dealId === null;
          let retire = false;
          let previousFailed = false;
          if (shard && shard.dealId !== null) {
            let prev: Awaited<ReturnType<typeof this.readDeal>>;
            try { prev = await this.readDeal(shard.dealId); } catch { continue; } // decided only on a successful read
            previousFailed = prev[13] === STATUS.Failed;
            vacant = previousFailed || prev[13] === STATUS.Cancelled;
            // a shard being retired whose old deal still runs: the late deal is its replacement
            retire = prev[13] === STATUS.Active && this.isRetiring(shard);
          }
          if (set && shard && (vacant || retire)) {
            let listing: ProviderListing | undefined;
            try { listing = (await readListings(publicClient, this.opts.registry)).find((l) => l.address.toLowerCase() === c.provider.toLowerCase()); } catch { continue; }
            if (!listing) continue; // unlisted for now: decided on a later pass
            const previous = shard.dealId;
            if (previous !== null && previousFailed) {
              // as keep() does for a failed deal: its provider is slashed and its wallet freed
              if (shard.provider) await this.slash(shard.provider.address, previous, shard.index, this.walletOf(shard));
              if (shard.wallet !== undefined) await this.opts.dealWallets?.release(shard.wallet, previous);
            }
            if (previous !== null && retire) {
              // the retired deal runs to its end beside the new one, kept (settled, its wallet bound) until then
              this.extraDeals.push({ dealId: String(previous), setId: c.setId, index: c.index, provider: shard.provider?.address ?? '', ...(shard.wallet !== undefined ? { wallet: shard.wallet } : {}), ...(shard.vault ? { vault: true } : {}) });
              this.retiring.delete(shard);
            }
            shard.dealId = dealId;
            shard.provider = listing;
            if (c.wallet !== undefined) shard.wallet = c.wallet; else delete shard.wallet;
            if (c.vault) shard.vault = true; else delete shard.vault;
            if (c.replicaNonce) {
              const replica = await this.replicaOf(set, shard, c.replicaNonce).catch(() => null);
              if (replica) shard.replica = replica; else delete shard.replica;
            }
            this.failedSince.delete(shard);
            this.repairDue.delete(shard);
            this.emit({ kind: 'adopted', index: c.index, dealId, detail: `${c.provider} accepted after the refusal: deal adopted${previous !== null ? ` in place of ${previous}` : ''}` });
            await this.opts.onChange?.(set);
          } else {
            this.extraDeals.push(c);
            this.emit({ kind: 'error', index: c.index, dealId, detail: `a refused deal turned Active while its shard has a live deal: kept to its end as an extra deal${c.wallet !== undefined ? ` (deal wallet ${c.wallet} stays bound to it)` : ''}` });
          }
          done();
        } else {
          // Open → Active → Failed between two passes: its provider is slashed before the entry goes
          if (status === STATUS.Failed) {
            const w = c.wallet !== undefined && this.opts.dealWallets ? this.opts.dealWallets.client(c.wallet) : this.opts.walletClient;
            await this.slash(d[1], dealId, c.index, w);
          }
          if (c.wallet !== undefined) await this.opts.dealWallets?.release(c.wallet, dealId);
          done();
        }
      } catch (err) {
        this.emit({ kind: 'error', index: c.index, dealId, detail: `pending cancel: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}` });
      }
    }
  }

  /**
   * After `owner setup` moved the escrow (spending stopped): one last pass of what only gives money back — cancel this
   * node's refused deals still Open, withdraw what the old escrow owes the main wallet and every deal wallet — then the
   * lines for what is still left (an Open deal, a refund owed) with the exact manual command, for the log. Nothing is
   * written to owner.json any more, so this list is the record.
   */
  async stopReport(rpcUrl: string, repairVault?: Address): Promise<string[]> {
    const { escrow, publicClient, walletClient } = this.opts;
    try { await this.settlePendingOrphans(); await this.settlePendingCancels(); } catch { /* listed below */ }
    try { await this.withdrawOwed(); } catch { /* listed below */ }
    const lines: string[] = [];
    for (const c of this.pendingCancels) {
      let status: number | null = null;
      try { status = (await this.readDeal(BigInt(c.dealId)))[13]; } catch { /* unknown: listed anyway */ }
      if (status !== null && status !== STATUS.Open) continue;
      if (c.vault) {
        lines.push(`deal ${c.dealId} (a repair through the RepairVault) is still Open on escrow ${escrow}: cancel it from a delegate of the pin, e.g. cast send ${repairVault ?? '<RepairVault>'} "cancel(uint256)" ${c.dealId} --rpc-url ${rpcUrl} --private-key <the delegate's key>`);
        continue;
      }
      const from = c.wallet !== undefined ? `deal wallet ${c.wallet} (m/369'/1'/${c.wallet}' of the owner key)` : 'the owner key';
      lines.push(`deal ${c.dealId} is still Open on escrow ${escrow}: cancel it from ${from}, e.g. cast send ${escrow} "cancelDeal(uint256)" ${c.dealId} --rpc-url ${rpcUrl} --private-key <that key>`);
    }
    for (const o of this.pendingOrphans) {
      lines.push('a createDeal for shard ' + o.index + ' of set ' + (o.setId || '(no id)') + ' was sent ' + (o.hash ? '(tx ' + o.hash + ') ' : '') + 'and its receipt timed out: it may still mine as an Open deal on escrow ' + escrow + ' escrowing the price — watch for its DealCreated log (root ' + o.root + ') and cancel that deal from ' + (o.wallet !== undefined ? 'deal wallet ' + o.wallet : 'the main wallet') + ' if it lands');
    }
    const tokens = [...new Set(this.opts.sets.map((x) => x.terms.token.toLowerCase()))] as Address[];
    for (const token of tokens) {
      let owed = 0n;
      try { owed = await publicClient.readContract({ address: escrow, abi: ESCROW_ABI, functionName: 'owed', args: [token, walletClient.account.address] }); } catch { continue; }
      if (owed > 0n) lines.push(`escrow ${escrow} still owes ${owed} of ${token} to ${walletClient.account.address}: cast send ${escrow} "withdraw(address)" ${token} --rpc-url ${rpcUrl} --private-key <the owner key>`);
    }
    for (const w of (await this.opts.dealWallets?.reclaimAll?.().catch(() => [])) ?? []) {
      lines.push(`escrow ${escrow} still owes ${w.owed} to deal wallet ${w.index} (${w.address}): cast send ${escrow} "withdraw(address)" ${w.token} --rpc-url ${rpcUrl} --private-key <m/369'/1'/${w.index}' of the owner key>`);
    }
    return lines;
  }

  /** Whether `owner` (a deal's d[0]) is this node: its main wallet, or the deal wallet `wallet`. */
  private ownDeal(owner: string, wallet?: number): boolean {
    const mine = [this.opts.walletClient.account.address, ...(wallet !== undefined && this.opts.dealWallets ? [this.opts.dealWallets.client(wallet).account.address] : [])];
    return mine.some((a) => a.toLowerCase() === owner.toLowerCase());
  }

  /**
   * Deals kept to their end beside their shard's own deal (a provider accepted after its refusal): settled when an
   * epoch's window has closed, slashed when they fail; their deal wallet is freed when they end.
   */
  private async keepExtraDeals(): Promise<void> {
    const { publicClient, escrow } = this.opts;
    for (const e of [...this.extraDeals]) {
      const dealId = BigInt(e.dealId);
      try {
      const w = e.wallet !== undefined && this.opts.dealWallets ? this.opts.dealWallets.client(e.wallet) : this.opts.walletClient;
      let d: Awaited<ReturnType<typeof this.readDeal>>;
      try { d = await this.readDeal(dealId); } catch { continue; }
      const [owner, provider, , , , epochs, , , , , settled, , , status] = d;
      if (!e.vault && !this.ownDeal(owner, e.wallet)) { this.extraDeals.splice(this.extraDeals.indexOf(e), 1); this.saveMemory(); continue; }
      if (status === STATUS.Active && settled < epochs) {
        const [byTime, , closesAt] = await publicClient.readContract({ address: escrow, abi: ESCROW_ABI, functionName: 'windowOf', args: [dealId, settled] });
        const now = byTime ? (await publicClient.getBlock({ blockTag: 'latest' })).timestamp : await publicClient.getBlockNumber();
        if (now > closesAt) await this.send(w, () => w.writeContract({ address: escrow, abi: ESCROW_ABI, functionName: 'settle', args: [dealId, 16n], chain: w.chain }));
        continue;
      }
      if (status === STATUS.Active || status === STATUS.Open) continue;
      if (status === STATUS.Failed) await this.slash(provider, dealId, e.index, w);
      if (e.wallet !== undefined) await this.opts.dealWallets?.release(e.wallet, dealId);
      this.extraDeals.splice(this.extraDeals.indexOf(e), 1);
      this.saveMemory();
      } catch (err) {
        // one deal's failure never stops the others
        this.emit({ kind: 'error', index: e.index, dealId, detail: `extra deal: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}` });
      }
    }
  }

  private readDeal(dealId: bigint) {
    return this.opts.publicClient.readContract({ address: this.opts.escrow, abi: ESCROW_ABI, functionName: 'deals', args: [dealId] });
  }

  /** Whether deal `dealId` is Active with `provider` (its accept landed), read again on a failed read. */
  private async acceptedOnChain(dealId: bigint, provider: string): Promise<boolean> {
    for (let i = 0; i < 3; i++) {
      try {
        const d = await this.opts.publicClient.readContract({ address: this.opts.escrow, abi: ESCROW_ABI, functionName: 'deals', args: [dealId] });
        return d[13] === STATUS.Active && d[1].toLowerCase() === provider.toLowerCase();
      } catch {
        await new Promise((r) => setTimeout(r, 500 * (i + 1)));
      }
    }
    return false;
  }

  /** Runs a pass now and then every `intervalMs` (default one minute). */
  start(intervalMs = 60_000): void {
    if (this.timer) return;
    runningKeepers.add(this);
    void this.tick();
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    runningKeepers.delete(this);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass over every shard of every set. Concurrent calls return immediately. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      try { await this.settlePendingOrphans(); await this.settlePendingCancels(); } catch (err) {
        this.emit({ kind: 'error', detail: `pending cancels: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}` });
      }
      try { await this.keepExtraDeals(); } catch (err) {
        this.emit({ kind: 'error', detail: `extra deals: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}` });
      }
      for (const set of this.opts.sets) {
        for (const shard of set.deals) {
          try { await this.keep(set, shard); } catch (err) {
            this.emit({ kind: 'error', index: shard.index, ...(shard.dealId !== null ? { dealId: shard.dealId } : {}), detail: err instanceof Error ? err.message : String(err) });
          }
        }
        try { await this.spread(set); } catch (err) {
          this.emit({ kind: 'error', detail: `cohorts: ${err instanceof Error ? err.message : String(err)}` });
        }
      }
      try { await this.withdrawOwed(); } catch (err) {
        this.emit({ kind: 'error', detail: `refunds: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}` });
      }
    } finally {
      this.running = false;
    }
  }

  /**
   * Refunds the escrow owes the main wallet (a cancelled offer, a failed or closed deal it paid) are withdrawn to it, one
   * transaction per token when anything is owed. Deal wallets withdraw their own (dealWallets.ts); a RepairVault's go
   * back to its budget.
   */
  private async withdrawOwed(): Promise<void> {
    if (this.opts.delegate || this.opts.payer) return;
    const { publicClient, walletClient, escrow } = this.opts;
    // every token a set pays in (a set's deals are opened in its terms' token)
    for (const o of this.pendingOrphans) {
      lines.push('a createDeal for shard ' + o.index + ' of set ' + (o.setId || '(no id)') + ' was sent ' + (o.hash ? '(tx ' + o.hash + ') ' : '') + 'and its receipt timed out: it may still mine as an Open deal on escrow ' + escrow + ' escrowing the price — watch for its DealCreated log (root ' + o.root + ') and cancel that deal from ' + (o.wallet !== undefined ? 'deal wallet ' + o.wallet : 'the main wallet') + ' if it lands');
    }
    const tokens = [...new Set(this.opts.sets.map((x) => x.terms.token.toLowerCase()))] as Address[];
    for (const token of tokens) {
      const owed = await publicClient.readContract({ address: escrow, abi: ESCROW_ABI, functionName: 'owed', args: [token, walletClient.account.address] });
      if (owed === 0n) continue;
      try {
        await this.send(walletClient, () => walletClient.writeContract({ address: escrow, abi: ESCROW_ABI, functionName: 'withdraw', args: [token], chain: walletClient.chain }), true);
      } catch (err) {
        // someone else withdrew it between the read and the send: nothing is lost
        if (/NothingOwed/.test(err instanceof Error ? err.message : String(err))) continue;
        throw err;
      }
      this.emit({ kind: 'settled', detail: `withdrew ${owed} owed by the escrow (${token}) to ${walletClient.account.address}` });
    }
  }

  private async keep(set: ShardSet, shard: ShardDeal): Promise<void> {
    const { publicClient, escrow } = this.opts;
    const walletClient = this.walletOf(shard);
    if (shard.dealId === null) { if (!set.paused && !this.opts.delegate) await this.replace(set, shard); return; }
    const dealId = shard.dealId;
    const read = () => publicClient.readContract({ address: escrow, abi: ESCROW_ABI, functionName: 'deals', args: [dealId] });
    let d = await read();
    let [, , , , , epochs, epochBlocks, startBlock, , , settled, , , status] = d;
    if (status === STATUS.Active && settled < epochs) {
      const [byTime, , closesAt] = await publicClient.readContract({ address: escrow, abi: ESCROW_ABI, functionName: 'windowOf', args: [dealId, settled] });
      const now = byTime ? (await publicClient.getBlock({ blockTag: 'latest' })).timestamp : await publicClient.getBlockNumber();
      if (now > closesAt) {
        await this.send(walletClient, () => walletClient.writeContract({ address: escrow, abi: ESCROW_ABI, functionName: 'settle', args: [dealId, 16n], chain: walletClient.chain }));
        this.stats.settled += 1;
        this.emit({ kind: 'settled', index: shard.index, dealId: shard.dealId, detail: `through epoch ${settled}` });
        d = await read();
        [, , , , , epochs, epochBlocks, startBlock, , , settled, , , status] = d;
      }
    }
    if (status === STATUS.Active && this.isRetiring(shard)) {
      this.emit({ kind: 'retired', index: shard.index, dealId, detail: `provider ${shard.provider?.address ?? '?'} keeps failing reads` });
      const old = { provider: shard.provider?.address ?? '', wallet: shard.wallet, vault: shard.vault };
      await this.replace(set, shard);
      // The intent stays until a replacement holds the shard (a refused offer whose deal turns Active later still lands
      // as it; the next pass tries again). Once replaced, the old deal runs to its end beside it, kept and settled.
      if (shard.dealId !== dealId) {
        this.retiring.delete(shard);
        this.extraDeals.push({ dealId: String(dealId), setId: set.id ?? '', index: shard.index, provider: old.provider, ...(old.wallet !== undefined ? { wallet: old.wallet } : {}), ...(old.vault ? { vault: true } : {}) });
        this.saveMemory();
      }
      return;
    }
    if (status !== STATUS.Failed) {
      this.failedSince.delete(shard);
      // a deal that ran its course frees its wallet for another file's deal
      if (status !== STATUS.Active && status !== STATUS.Open && shard.wallet !== undefined) await this.opts.dealWallets?.release(shard.wallet, dealId);
      return;
    }
    if (!this.failedSince.has(shard)) {
      this.failedSince.set(shard, Date.now());
      this.emit({ kind: 'failed', index: shard.index, dealId, detail: `provider ${shard.provider?.address ?? '?'} lost the deal` });
      if (shard.provider) await this.slash(shard.provider.address, dealId, shard.index, walletClient);
      if (shard.wallet !== undefined) await this.opts.dealWallets?.release(shard.wallet, dealId);
    }
    if (set.paused) return;
    // Someone may have replaced it already: the owner's keeper, or a delegate through the vault. A RepairVault deal is
    // owned by the vault, not by a deal wallet, so an adopted shard carries no wallet.
    const found = await this.opts.adopt?.(set, shard).catch(() => null);
    if (found) {
      shard.dealId = found.dealId;
      shard.provider = found.provider;
      delete shard.wallet;
      shard.vault = true;
      if (found.replicaNonce) {
        const replica = await this.replicaOf(set, shard, found.replicaNonce).catch(() => null);
        if (replica) shard.replica = replica; else delete shard.replica;
      }
      this.failedSince.delete(shard);
      this.emit({ kind: 'adopted', index: shard.index, dealId: found.dealId, detail: `already replaced with ${found.provider.address}` });
      await this.opts.onChange?.(set);
      return;
    }
    const delegate = this.opts.delegate;
    if (delegate) {
      const wait = delegate.waitMs(set, shard) - (Date.now() - this.failedSince.get(shard)!);
      if (wait > 0) { this.emit({ kind: 'waiting', index: shard.index, dealId, detail: `the owner has ${Math.ceil(wait / 60_000)} min more to replace it` }); return; }
    }
    await this.replace(set, shard);
    if (shard.dealId !== dealId) this.failedSince.delete(shard);
  }

  /**
   * The whitened copy someone else opened a deal for (its nonce from the RepairVault event): its CIDs, derived from
   * the shard rebuilt here and k_set. Null when this node cannot derive k_set or rebuild the shard.
   */
  private async replicaOf(set: ShardSet, shard: ShardDeal, nonce: string): Promise<ReplicaRecord | null> {
    const setKey = set.uniqueReplicas ? (this.opts.replicaKey?.(set) ?? null) : null;
    if (!setKey) return null;
    const inner = new ReplicaBlockstore(this.opts.network, set.deals.flatMap((d) => (d.replica && d !== shard
      ? [{ plain: shardBlocks(set.layout, d.index), record: d.replica, dealKey: replicaDealKey(setKey, d.index, d.replica.nonce) }] : [])));
    const rebuild = new ErasureBlockstore(inner, [set.layout]);
    const blocks: Uint8Array[] = [];
    for (const cid of shardBlocks(set.layout, shard.index)) {
      const b = await rebuild.get(cid);
      if (!b) return null;
      blocks.push(b);
    }
    return { v: 1, nonce, cids: (await whitenShard(blocks, replicaDealKey(setKey, shard.index, nonce))).cids };
  }

  /** Tells a change in the set's operator spread, and with `rebalance` moves one excess shard to an operator under the cap. */
  private async spread(set: ShardSet): Promise<void> {
    const risk = this.tell(set);
    if (!this.opts.rebalance || this.opts.delegate || set.paused || risk.compliant || set.deals.some((d) => d.dealId === null)) return;
    if (Date.now() - (this.movedAt.get(set) ?? -Infinity) < (this.opts.rebalanceEveryMs ?? 3_600_000)) return;
    this.movedAt.set(set, Date.now());
    const shard = set.deals.find((d) => d.index === risk.excess[0]);
    if (!shard) return;
    await this.replace(set, shard, 'move');
    this.tell(set);
  }

  /** The set's operator spread, told when it changed (a risk from the start, any change after). */
  private tell(set: ShardSet): CohortRisk {
    const risk = cohortRiskOf(set, this.opts.cohorts);
    const note = cohortNote(risk, set.layout);
    if (this.riskTold.get(set) !== note) {
      if (this.riskTold.has(set) || !risk.compliant) this.emit({ kind: 'cohort-risk', detail: note });
      this.riskTold.set(set, note);
    }
    return risk;
  }

  /** Best effort: a registry without slashing, or a deal already slashed, is not an error for the keeper. */
  private async slash(provider: Address, dealId: bigint, index: number, walletClient = this.opts.walletClient): Promise<void> {
    const { publicClient, registry } = this.opts;
    try {
      if (await publicClient.readContract({ address: registry, abi: REGISTRY_ABI, functionName: 'slashedDeal', args: [dealId] })) return;
      await this.send(walletClient, () => walletClient.writeContract({ address: registry, abi: REGISTRY_ABI, functionName: 'slash', args: [provider, dealId], chain: walletClient.chain }));
      this.stats.slashed += 1;
      this.emit({ kind: 'slashed', index, dealId, detail: `bond of ${provider}` });
    } catch (err) {
      this.emit({ kind: 'error', index, dealId, detail: `slash: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}` });
    }
  }

  /**
   * Places `shard` with a new provider: its first deal, the replacement of a failed one, or (`move`) a move off an
   * operator holding too many of the file's shards. A move only goes to an operator under the cap and gives up quietly
   * when there is none; placing and replacing fill new operators first and, when there are none, still place.
   */
  private async replace(set: ShardSet, shard: ShardDeal, mode: 'keep' | 'move' = 'keep'): Promise<void> {
    const first = shard.dealId === null;
    const move = mode === 'move';
    const { publicClient, escrow, registry } = this.opts;
    if (!this.due(set, shard, first)) return;
    // a refused deal of this shard may still be Open (its cancel failed): it may yet be accepted, so nothing else is
    // offered until it is cancelled or adopted
    if (this.pendingCancels.some((c) => c.setId === (set.id ?? '') && c.index === shard.index) || this.pendingOrphans.some((o) => o.setId === (set.id ?? '') && o.index === shard.index)) {
      this.emit({ kind: 'waiting', index: shard.index, detail: 'a refused deal of this shard is still open on chain; it is cancelled first' });
      return;
    }
    // A move keeps the old deal's end: the new deal covers only its remaining epochs.
    let epochsLeft: bigint | null = null;
    if (move && shard.dealId !== null) {
      const d = await publicClient.readContract({ address: escrow, abi: ESCROW_ABI, functionName: 'deals', args: [shard.dealId] });
      const [, , , , , epochs, , , , , settled, , , status] = d;
      if (status !== STATUS.Active || epochs - settled < 2n) return; // ending anyway: the next placement follows the rule
      epochsLeft = epochs - settled;
    }
    // 1. Candidates: reputable, and independent of the providers holding the other shards.
    const others = set.deals.filter((x) => x !== shard).flatMap((x) => (x.provider ? [x.provider] : []));
    const cap = maxPerCohort(set.layout);
    const sources = this.opts.cohorts;
    const fullCohort = (p: ProviderListing) => others.filter((o) => cohortOf(o, sources) === cohortOf(p, sources)).length >= cap;
    const [listings, rep] = await Promise.all([readListings(publicClient, registry), readReputation(publicClient, escrow)]);
    const lost = shard.provider?.address.toLowerCase();
    const cooldown = this.refusalCooldown();
    const now = Date.now();
    const allow = set.allowProviders ? new Set(set.allowProviders.map((x) => x.toLowerCase())) : null;
    // an excluded operator, as the owner's map names it, or as the provider declared it (seen once its endpoint proved it)
    const excludedOps = new Set((this.opts.excludeOperators ?? DEFAULT_EXCLUDED_OPERATORS).flatMap((x) => cohortLabel(x) ?? []));
    const excludedOp = (l: Pick<ProviderListing, 'address' | 'operator'>): boolean => {
      const a = l.address.toLowerCase();
      if (!excludedOps.size || allow?.has(a)) return false;
      const pinned = sources?.pinned ? Object.entries(sources.pinned).find(([k]) => k.toLowerCase() === a)?.[1] : undefined;
      return [pinned, l.operator, this.declared.get(a)].some((x) => { const c = cohortLabel(x); return c !== null && excludedOps.has(c); });
    };
    // taken only once a provider said yes to the terms (preflight): a refusal then spends no deal wallet
    const needsWallet = set.unlinkable && !this.opts.payer;
    // a provider that already tied MAX_WALLETS_PER_PROVIDER deal wallets to this file is not a candidate at all
    const pool = listings.filter((l) => {
      const a = l.address.toLowerCase();
      return a !== lost && (!allow || allow.has(a)) && !excludedOp(l) && !(now < (this.refusedUntil.get(a) ?? -Infinity)) && !(needsWallet && this.capped(set, a));
    });
    const pick = (exclude: ReadonlySet<string>, shardGiB: number): ProviderListing => selectProviders(pool.filter((l) => !exclude.has(l.address.toLowerCase())), rep, {
      count: 1, shardGiB, avoid: others, maxPricePerGiBEpoch: set.terms.pricePerGiBEpoch, ...(this.opts.allowSameSubnet ? { allowSameSubnet: true } : {}),
      ...(sources ? { cohorts: sources } : {}), maxPerCohort: cap, degrade: !move,
    })[0]!;
    // Why no candidate is left, for the log: an empty listing reads very differently from a full one held elsewhere.
    const whyNone = (shardGiB: number): string => {
      const held = new Set(others.map((o) => o.address.toLowerCase()));
      const counts = { listed: listings.length, notAllowed: 0, excluded: 0, holdOthers: 0, lost: 0, refused: 0, capped: 0, unreliable: 0, priceOrCapacity: 0 };
      for (const l of listings) {
        const a = l.address.toLowerCase();
        if (allow && !allow.has(a)) counts.notAllowed++;
        else if (excludedOp(l)) counts.excluded++;
        else if (a === lost) counts.lost++;
        else if (held.has(a)) counts.holdOthers++;
        else if (now < (this.refusedUntil.get(a) ?? -Infinity)) counts.refused++;
        else if (needsWallet && this.capped(set, a)) counts.capped++;
        else if (reliability(rep.get(a)) < 0.5) counts.unreliable++;
        else if (l.pricePerGiBEpoch > set.terms.pricePerGiBEpoch || l.capacityGiB < shardGiB) counts.priceOrCapacity++;
      }
      return `${counts.listed} listed: ${allow ? `${counts.notAllowed} outside this pin's allowed list, ` : ''}${counts.excluded ? `${counts.excluded} run by an excluded operator (${[...excludedOps].join(', ')}), ` : ''}${counts.holdOthers} hold other shards, ${counts.lost} lost it, ${counts.refused} refused recently, ${counts.capped ? `${counts.capped} refused this file after a yes ${MAX_WALLETS_PER_PROVIDER} times, ` : ''}`
        + `${counts.unreliable} below reliability, ${counts.priceOrCapacity} over price or full; the rest share a wallet, peer or subnet`
        + (counts.listed <= set.deals.length ? ' — too few providers are listed (an unlisted bond? see `provider: unlisted`)' : '');
    };
    // A move with no operator to go to costs nothing: no rebuild, no transaction.
    if (move) { try { pick(new Set(), 1); } catch { return; } }

    // 2. Rebuild the shard here from the surviving providers, so a new provider can fetch it from this node. Unique
    //    replicas are read through their deals' whitened copies (any k deals decode the stripe).
    const setKey = set.uniqueReplicas ? (this.opts.replicaKey?.(set) ?? null) : null;
    if (set.uniqueReplicas && !setKey) { this.emit({ kind: 'unreplaceable', index: shard.index, detail: 'this node cannot derive the replica key of the set' }); return; }
    const inner = setKey
      ? new ReplicaBlockstore(this.opts.network, set.deals.flatMap((d) => (d.replica
        ? [{ plain: shardBlocks(set.layout, d.index), record: d.replica, dealKey: replicaDealKey(setKey, d.index, d.replica.nonce) }] : [])))
      : this.opts.network;
    const rebuild = new ErasureBlockstore(inner, [set.layout]);
    const cids = shardBlocks(set.layout, shard.index);
    const blocks: Uint8Array[] = [];
    for (const cid of cids) {
      const b = await rebuild.get(cid);
      if (!b) { this.emit({ kind: 'unreplaceable', index: shard.index, detail: `fewer than ${set.layout.k} shards reachable for ${cid}` }); return; }
      blocks.push(b);
      if (!setKey && !(await this.opts.network.has(cid))) await this.opts.network.put(cid, b);
    }
    this.emit({ kind: 'rebuilt', index: shard.index, detail: `${blocks.length} block(s)` });
    // Unlinkable: zeros after the shard (whitened or plain) pad its tree to a segment bucket, so the deal's size names
    // a bucket, not this file. Providers append the same zeros (offer `pad`).
    const segments = blocks.reduce((n, b) => n + Math.max(1, Math.ceil(b.length / SEGMENT_SIZE)), 0);
    const pad = set.unlinkable ? paddingBytes(segments) / SEGMENT_SIZE : 0;
    const withPad = (bs: Uint8Array[]): Uint8Array[] => (pad ? [...bs, new Uint8Array(pad * SEGMENT_SIZE)] : bs);
    const plainCommitment = setKey ? null : (await StorageTree.build(withPad(blocks))).commitment();
    if (plainCommitment && set.unlinkable && plainCommitment.segmentCount !== bucketSegments(segments)) throw new Error('padded tree is not a bucket');

    // priced on the padded size: the provider's floor counts every segment of the deal
    const shardGiB = Math.max(1, Math.ceil((blocks.reduce((n, b) => n + b.length, 0) + pad * SEGMENT_SIZE) / 1024 ** 3));
    const { epochBlocks, pricePerGiBEpoch, stake, token } = set.terms;
    // a padded shard is challenged in proportion to its padding, so dropped real data is caught as fast as unpadded
    const challenges = pad ? challengesForShard(set.terms.challenges, segments, segments + pad) : set.terms.challenges;
    const epochs = epochsLeft ?? set.terms.epochs;
    const pricePerEpoch = pricePerGiBEpoch * BigInt(shardGiB);
    // the deal's size before any copy is whitened (whitening keeps every block's length): the preflight asks about it
    const segmentCount = plainCommitment?.segmentCount ?? segments + pad;
    const attempts = this.opts.attempts ?? 3;
    // a whitened copy put on this node for an offer: removed on every way out that does not hand it to a provider
    let replicaInFlight: ReplicaRecord | null = null;
    const dropReplica = async (): Promise<void> => {
      if (!replicaInFlight) return;
      for (const cid of replicaInFlight.cids) await this.opts.network.delete(cid).catch(() => undefined);
      replicaInFlight = null;
    };
    const tried = new Set<string>();
    // root of a createDeal sent whose outcome is not known yet (null: none in flight)
    let createdRoot: `0x${string}` | null = null;
    let createdHash: string | null = null;
    let createdProvider = '';
    let createdReplicaNonce: string | undefined;
    // The wallet that opens and pays: a fresh deal wallet for an unlinkable set, never the main wallet.
    let walletClient = this.opts.walletClient;
    let dealWallet: number | undefined;
    // A RepairVault payer (a delegate) pays from the pin's repair budget: no deal wallet, no owner wallet.
    const payer = this.opts.payer;

    try {
      for (let a = 0; a < attempts; a++) {
        let candidate: ProviderListing;
        try {
          candidate = pick(tried, shardGiB);
        } catch {
          if (dealWallet !== undefined) await this.opts.dealWallets?.release(dealWallet);
          if (!move) this.emit({ kind: 'unreplaceable', index: shard.index, detail: `no independent provider available (${whyNone(shardGiB)})` });
          return;
        }
        tried.add(candidate.address.toLowerCase());
        const spentKey = this.spentKey(set, candidate.address);
        if (this.opts.verifyEndpoints ?? true) {
          try {
            const { operator } = await verifyProviderEndpoint(this.opts.node, candidate, escrow);
            if (operator) { candidate = { ...candidate, operator }; this.declared.set(candidate.address.toLowerCase(), operator); }
          } catch (err) {
            this.stats.refused += 1;
            this.noteRefusal(candidate.address);
            this.emit({ kind: 'refused', index: shard.index, detail: err instanceof Error ? err.message : String(err) });
            continue;
          }
          // A test provider (or another excluded operator) is never offered a deal: skipped before any transaction.
          if (excludedOp(candidate)) {
            this.emit({ kind: 'refused', index: shard.index, detail: `${candidate.address} is run by ${candidate.operator}, an operator this node does not use (owner.json excludeOperators)` });
            a--;
            continue;
          }
          // The provider named an operator that already holds its share of this file: a move never goes there.
          if (move && fullCohort(candidate)) { a--; continue; }
        }

        // 3a. The free question first: would this provider take a deal on these terms now? A no costs nothing on chain
        //     (no deal wallet, no approve, no createDeal). Old providers do not answer it: they are offered as before.
        const pre = await sendDealPreflight(this.opts.node, candidate.endpoint, {
          v: 1, escrow, token, segmentCount, epochs: String(epochs), epochBlocks: String(epochBlocks),
          challenges, pricePerEpoch: String(pricePerEpoch), stake: String(stake),
        }).catch((err: unknown) => ({ ok: false, reason: err instanceof Error ? err.message : String(err), retryAfterMs: TEMPORARY_REFUSAL_MS }));
        const preflightYesAt = 'ok' in pre && pre.ok ? Date.now() : null;
        if ('ok' in pre && !pre.ok) {
          this.stats.refused += 1;
          const until = this.noteRefusal(candidate.address, pre.retryAfterMs);
          this.emit({ kind: 'refused', index: shard.index, detail: `before any transaction: ${pre.reason ?? 'no reason'} (asked again in ${Math.round((until - Date.now()) / 60_000)} min)` });
          continue;
        }
        if (needsWallet && dealWallet === undefined) {
          const taken = this.opts.dealWallets && set.id ? await this.opts.dealWallets.take(set.id, pricePerEpoch * epochs) : null;
          if (!taken) { this.emit({ kind: 'waiting', index: shard.index, detail: 'no funded deal wallet yet; the pool tops one up' }); return; }
          walletClient = taken.client;
          dealWallet = taken.index;
        }

        // Unique replicas: fresh bytes for every deal offered, so no provider ever holds two equal copies. Made only
        // now, after the endpoint and the preflight said yes: a no leaves nothing on this node.
        let replica: ReplicaRecord | null = null;
        let c = plainCommitment;
        if (setKey) {
          const nonce = newReplicaNonce();
          const w = await whitenShard(blocks, replicaDealKey(setKey, shard.index, nonce));
          replica = { v: 1, nonce, cids: w.cids };
          replicaInFlight = replica;
          for (let i = 0; i < w.cids.length; i++) if (!(await this.opts.network.has(w.cids[i]!))) await this.opts.network.put(w.cids[i]!, w.blocks[i]!);
          c = (await StorageTree.build(withPad(w.blocks))).commitment();
        }
        const commitment = c!;

        // 3. The set's terms, new provider. The amount is checked against the token as the chain reports it, the wallet
        // and the owner's cap first: a units mistake is refused here, before any gas, never sent to createDeal.
        // (A RepairVault payer is bounded by the vault: the owner's budget, price and term caps, not the delegate's wallet.)
        const meta = payer ? null : await readTokenMeta(publicClient, token);
        // the total is what createDeal pulls from the owner; the stake is the provider's own, posted on accept
        const problem = !meta ? null : dealAmountProblem({
          total: pricePerEpoch * epochs, meta, ...(set.terms.decimals !== undefined ? { pricedDecimals: set.terms.decimals } : {}),
          balance: await readTokenBalance(publicClient, token, walletClient.account.address),
          tokenUsd: tokenUsdFor(meta, this.opts.tokenUsd), ...(this.opts.maxDealUsd !== undefined ? { maxDealUsd: this.opts.maxDealUsd } : {}),
        });
        if (problem) {
          await dropReplica();
          if (dealWallet !== undefined) await this.opts.dealWallets?.release(dealWallet);
          this.emit({ kind: 'error', index: shard.index, detail: `not opened: ${problem}` });
          return;
        }
        let newId: bigint;
        if (payer) {
          this.mustSpend();
          newId = await payer.open({
            set, shard, provider: candidate.address, token, root: `0x${commitment.root}`, segmentCount: BigInt(commitment.segmentCount),
            epochs, epochBlocks, pricePerEpoch, stake, challenges, ...(replica ? { replicaNonce: replica.nonce } : {}),
          });
        } else {
          await this.send(walletClient, () => walletClient.writeContract({ address: token, abi: ERC20_ABI, functionName: 'approve', args: [escrow, pricePerEpoch * epochs], chain: walletClient.chain }));
          // from here the wallet is tied to this file on chain (even if the deal is refused and cancelled)
          if (dealWallet !== undefined) await this.opts.dealWallets?.commit?.(dealWallet);
          createdRoot = `0x${commitment.root}`; createdProvider = candidate.address; createdReplicaNonce = replica?.nonce; createdHash = null;
          const created = await this.send(walletClient, () => walletClient.writeContract({
            address: escrow, abi: ESCROW_ABI, functionName: 'createDeal', chain: walletClient.chain,
            args: [candidate.address, token, `0x${commitment.root}`, BigInt(commitment.segmentCount), epochs, epochBlocks, pricePerEpoch, stake, challenges],
          }), false, (hash) => { createdHash = hash; });
          const receipt = await publicClient.getTransactionReceipt({ hash: created });
          const log = parseEventLogs({ abi: ESCROW_ABI, logs: receipt.logs, eventName: 'DealCreated' })[0];
          if (!log) throw new Error('DealCreated not found in the receipt');
          newId = log.args.id;
          createdRoot = null; createdHash = null;
        }
        this.emit({ kind: 'offered', index: shard.index, dealId: newId, detail: candidate.address });
        const offeredAt = Date.now();

        let noAnswer = false;
        let silent = false;
        const reply = await sendDealOffer(this.opts.node, candidate.endpoint, {
          v: 1, escrow, dealId: String(newId), shard: { layout: set.layout as never, index: shard.index, ...(replica ? { replica: { v: 1, cids: [...replica.cids] } } : {}), ...(pad ? { pad } : {}) },
        }).catch((err: unknown): OfferReply => {
          // No answer. A dial that failed is as often this node's network as a dead provider: it never counts toward the
          // wallet cap. A provider that took the offer stream and then said nothing (OfferNoReplyError) does count.
          noAnswer = true;
          silent = err instanceof OfferNoReplyError;
          return { accepted: false, reason: err instanceof Error ? err.message : String(err), retryAfterMs: TEMPORARY_REFUSAL_MS };
        });

        // 4. Not accepted (or no answer): the deal may still have been accepted on chain (a reply lost on the way, an
        //    accept that landed late). It is read again before the cancel; an Active deal is adopted, never cancelled.
        let adopted = false;
        if (!reply.accepted) {
          adopted = await this.acceptedOnChain(newId, candidate.address);
          if (!adopted) {
            try {
              // a cancel gives the escrowed price back: it still goes after an escrow move, so nothing stays locked
              if (payer) await payer.cancel(newId);
              else await this.send(walletClient, () => walletClient.writeContract({ address: escrow, abi: ESCROW_ABI, functionName: 'cancelDeal', args: [newId], chain: walletClient.chain }), true);
            } catch (err) {
              // the accept landed between the read and the cancel: WrongStatus, and the deal is the provider's now
              const wrongStatus = /WrongStatus|reverted/i.test(err instanceof Error ? err.message : String(err));
              if (!(wrongStatus && (adopted = await this.acceptedOnChain(newId, candidate.address)))) {
                // The cancel did not go through (an RPC error, a timeout) and the deal may still be Open: its wallet
                // stays bound to it and the cancel is tried again on the next pass. Nothing more is offered now.
                this.pendingCancels.push({
                  dealId: String(newId), setId: set.id ?? '', index: shard.index, provider: candidate.address,
                  ...(dealWallet !== undefined ? { wallet: dealWallet } : {}), ...(payer ? { vault: true } : {}),
                  ...(replica ? { replicaNonce: replica.nonce } : {}),
                });
                if (dealWallet !== undefined) await this.opts.dealWallets?.bind?.(dealWallet, newId);
                dealWallet = undefined; // not freed on the way out
                this.noteRefusal(candidate.address);
                await dropReplica();
                this.emit({ kind: 'error', index: shard.index, dealId: newId, detail: `cancel of the refused deal failed; tried again next pass (${err instanceof Error ? err.message.split('\n')[0] : String(err)})` });
                return;
              }
            }
          }
          if (adopted) this.emit({ kind: 'offered', index: shard.index, dealId: newId, detail: `${candidate.address} accepted on chain after "${reply.reason ?? 'no reply'}": deal adopted` });
        }

        if (reply.accepted || adopted) {
          const previous = shard.dealId;
          shard.dealId = newId;
          shard.provider = candidate;
          if (dealWallet !== undefined) { shard.wallet = dealWallet; await this.opts.dealWallets?.bind?.(dealWallet, newId); } else delete shard.wallet;
          if (payer) shard.vault = true; else delete shard.vault;
          if (set.unlinkable) {
            this.repairDue.delete(shard);
            this.nextOpen.set(set, Date.now() + delayIn(this.opts.spread ?? DEAL_SPREAD, this.opts.rand ?? Math.random));
          }
          if (replica) {
            shard.replica = replica;
            // The provider fetched the whole copy before accepting; this node keeps the plain file, not every deal's copy.
            for (const cid of replica.cids) await this.opts.network.delete(cid).catch(() => undefined);
            replicaInFlight = null;
          }
          this.stats[move ? 'moved' : first ? 'placed' : 'replaced'] += 1;
          this.emit({
            kind: move ? 'moved' : first ? 'placed' : 'replaced', index: shard.index, dealId: newId,
            detail: move ? `${candidate.address} (another operator); deal ${String(previous)} runs to its end` : candidate.address,
          });
          await this.opts.onChange?.(set);
          return;
        }
        this.stats.refused += 1;
        // A refusal after createDeal already cost a round on chain (and tied a deal wallet to this file): whatever the
        // provider says about trying again, it waits the full cooldown. Only a preflight no is retried sooner.
        this.noteRefusal(candidate.address);
        // The cap counts what the provider did: a hard no (no retry named), or silence after it took the offer. A
        // temporary no (gas, a fetch that timed out) waits the hour but does not count; nor does this node's network.
        // (parseOfferReply keeps retryAfterMs only with a known temporary code: anything else is hard)
        // A gas no although the preflight said yes moments before (within its cache window) is not believed: hard.
        const gasLie = reply.code === 'gas' && preflightYesAt !== null && offeredAt - preflightYesAt < PREFLIGHT_FRESH_MS;
        if (dealWallet !== undefined) {
          // every wallet the provider tied counts toward the total cap, whatever its reason (the codes only shorten the
          // retry); a dial that failed (this node's network as often as the provider's) does not count, unless the
          // provider had answered the preflight moments before: then the refused connection is its own
          const dialAfterYes = noAnswer && !silent && preflightYesAt !== null && offeredAt - preflightYesAt < PREFLIGHT_FRESH_MS;
          if (!noAnswer || silent || dialAfterYes) this.walletsTied.set(spentKey, [...(this.walletsTied.get(spentKey) ?? []), Date.now()]);
          if (silent || (!noAnswer && (reply.code === undefined || gasLie))) this.walletsSpent.set(spentKey, [...(this.walletsSpent.get(spentKey) ?? []), Date.now()]);
          this.saveMemory();
        }
        this.emit({ kind: 'refused', index: shard.index, dealId: newId, detail: `${reply.reason ?? 'no reason'} (after the deal was opened: asked again in ${Math.round(this.refusalCooldown() / 60_000)} min)` });
        await dropReplica(); // never offered again
        // 8. The wallet paid a deal of this file (cancelled now): it never pays another. The next provider in this
        //    pass gets a fresh one (take() skips wallets that already paid for the set).
        if (dealWallet !== undefined) {
          await this.opts.dealWallets?.release(dealWallet);
          dealWallet = undefined;
          walletClient = this.opts.walletClient;
        }
      }
    } catch (err) {
      // A failed transaction frees the deal wallet it took and drops the whitened copy. But when
      // createDeal was sent and its outcome is unknown (receipt timeout, a log that did not parse)
      // the deal may still mine later as an Open deal nobody offered, escrowing the price: it is
      // settled only by proof — a matching DealCreated log cancelled/read, or a reverted receipt.
      // No proof yet (the main wallet's path included): record a PendingOrphan and watch it on
      // every pass; the wallet stays busy, the replica stays, and the shard stays unplaced.
      let settled = createdRoot === null;
      if (createdRoot !== null) {
        settled = await this.cancelOrphan(walletClient, createdRoot, shard.index);
        if (!settled && createdHash) {
          const r = await publicClient.getTransactionReceipt({ hash: createdHash as never }).catch(() => null);
          if (r && r.status !== 'success') settled = true;
        }
        if (!settled) {
          this.pendingOrphans.push({
            root: createdRoot, ...(createdHash ? { hash: createdHash } : {}), setId: set.id ?? '', index: shard.index,
            provider: createdProvider, ...(dealWallet !== undefined ? { wallet: dealWallet } : {}),
            ...(createdReplicaNonce ? { replicaNonce: createdReplicaNonce } : {}), since: Date.now(),
          });
          this.saveMemory();
          this.emit({ kind: 'error', index: shard.index, detail: 'createDeal receipt timed out and no DealCreated log proves it yet; watching it instead of freeing the wallet — it will be cancelled or adopted when it lands' });
        }
      }
      if (settled) {
        await dropReplica();
        if (dealWallet !== undefined) await this.opts.dealWallets?.release(dealWallet);
      }
      throw err;
    }
    if (dealWallet !== undefined) await this.opts.dealWallets?.release(dealWallet);
    if (!move) this.emit({ kind: 'unreplaceable', index: shard.index, detail: `${attempts} candidate(s) refused` });
  }
}
