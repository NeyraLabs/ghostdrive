/**
 * Storage on the Ghostdrive network for people without a node of their own (docs/PINNING.md):
 * the browser sends sealed ciphertext blocks to a storage broker, which keeps them hot and packs them into
 * Filecoin segments (segments.ts). Requests are signed by a storage account, a key only its owner can tie to their
 * Ghost ID (storageTokens.ts); the account's quota comes from unlinkable tokens a Ghost ID had issued, so the broker
 * never learns which blocks belong to which Ghost ID. During the migration window a Ghost ID may still sign puts
 * itself and use its free bytes directly (the old way), less whatever it took as tokens.
 *
 *   storage_put    "keep these blocks for me" (CIDs and sizes; the CIDs bind the bytes that come with the request)
 *   storage_drop   "I no longer need these blocks" (they stop counting at once; segments are compacted later)
 *   storage_usage  "how much do I use" (usage is read by its owner only)
 *
 * A request is good for REQUEST_TTL either side of the broker's clock, so a captured one cannot be replayed later.
 */

import { isCID } from './cid.js';
import { signObject, verifyObject, type Signed } from './signed.js';
import type { Signer } from './identity.js';
import { TOKEN_BATCH_MAX, TOKEN_BYTES, type StorageIssue, type StorageRedeem } from './storageTokens.js';

export const STORAGE_REQUEST_TTL_MS = 10 * 60_000;
/** Blocks in one put or drop: a reader's batch, and a bound on the request the broker reads before checking it. */
export const STORAGE_BATCH_MAX = 64;
/** Largest block (protocol v3: 256 KiB). */
export const STORAGE_BLOCK_MAX = 256 * 1024;

export type StorageKind = 'storage_put' | 'storage_drop' | 'storage_usage' | 'storage_buy' | 'storage_issue' | 'storage_redeem';

export interface StorageBlockRef { readonly [k: string]: string | number; readonly cid: string; readonly size: number }

/** hot: hot cache and Filecoin (fast reads, what agents read); cold: Filecoin only once packed (cheapest). */
export type StorageTier = 'hot' | 'cold';
export interface StoragePutBody { readonly [k: string]: number | string | readonly StorageBlockRef[]; readonly v: 1; readonly at: number; readonly blocks: readonly StorageBlockRef[]; readonly tier: StorageTier }
export interface StorageDropBody { readonly [k: string]: number | readonly string[]; readonly v: 1; readonly at: number; readonly cids: readonly string[] }
export interface StorageUsageBody { readonly [k: string]: number; readonly v: 1; readonly at: number }

/** What a person buys: `bytes` of `tier` for `months`; the payment comes separately (x402). */
export interface StorageBuyBody { readonly [k: string]: number | string; readonly v: 1; readonly at: number; readonly tier: StorageTier; readonly bytes: number; readonly months: number }
export type StoragePut = Signed<'storage_put', StoragePutBody>;
export type StorageBuy = Signed<'storage_buy', StorageBuyBody>;
export type StorageDrop = Signed<'storage_drop', StorageDropBody>;
export type StorageUsageRequest = Signed<'storage_usage', StorageUsageBody>;
export type StorageRequest = StoragePut | StorageDrop | StorageUsageRequest | StorageBuy | StorageIssue | StorageRedeem;

export const signStoragePut = (id: Signer, blocks: readonly { cid: string; size: number }[], at = Date.now(), tier: StorageTier = 'hot'): Promise<StoragePut> =>
  signObject(id, 'storage_put', { v: 1, at: Math.floor(at), tier, blocks: blocks.map((b) => ({ cid: b.cid, size: b.size })) });

/** The tier a put asks for; requests signed before tiers existed are hot. */
export const putTier = (p: StoragePut): StorageTier => (p.body.tier === 'cold' ? 'cold' : 'hot');

export const signStorageDrop = (id: Signer, cids: readonly string[], at = Date.now()): Promise<StorageDrop> =>
  signObject(id, 'storage_drop', { v: 1, at: Math.floor(at), cids: [...cids] });

export const signStorageBuy = (id: Signer, plan: { tier: StorageTier; bytes: number; months: number }, at = Date.now()): Promise<StorageBuy> =>
  signObject(id, 'storage_buy', { v: 1, at: Math.floor(at), tier: plan.tier, bytes: plan.bytes, months: plan.months });

export const signStorageUsage = (id: Signer, at = Date.now()): Promise<StorageUsageRequest> =>
  signObject(id, 'storage_usage', { v: 1, at: Math.floor(at) });

const ID = /^[a-z2-7]{50,60}$/;

const isRef = (b: unknown): b is StorageBlockRef => {
  const r = b as StorageBlockRef | null;
  return !!r && isCID(r.cid) && Number.isSafeInteger(r.size) && r.size >= 1 && r.size <= STORAGE_BLOCK_MAX;
};

function shapeProblem(r: StorageRequest): string | null {
  if (r.kind === 'storage_put') {
    const blocks: unknown = r.body.blocks;
    if (!Array.isArray(blocks) || blocks.length === 0 || blocks.length > STORAGE_BATCH_MAX) return `a put holds 1 to ${STORAGE_BATCH_MAX} blocks`;
    const refs: unknown[] = blocks;
    if (!refs.every(isRef)) return 'a block reference is malformed';
    if (new Set(refs.map((b) => b.cid)).size !== refs.length) return 'a block is listed twice';
    const tier: unknown = r.body.tier;
    if (tier !== undefined && tier !== 'hot' && tier !== 'cold') return 'the tier is hot or cold';
  }
  if (r.kind === 'storage_buy') {
    const { tier, bytes, months } = r.body;
    if (tier !== 'hot' && tier !== 'cold') return 'the tier is hot or cold';
    if (!Number.isSafeInteger(bytes) || bytes < 1e8 || bytes > 1e13) return 'buy 100 MB to 10 TB';
    if (!Number.isInteger(months) || months < 1 || months > 36) return 'buy 1 to 36 months';
  }
  if (r.kind === 'storage_issue') {
    const blinded: unknown = r.body.blinded;
    if (typeof r.body.key !== 'string' || !Array.isArray(blinded) || blinded.length === 0 || blinded.length > TOKEN_BATCH_MAX) return `ask for 1 to ${TOKEN_BATCH_MAX} tokens`;
    if (!(blinded as unknown[]).every((b) => typeof b === 'string' && /^[A-Za-z0-9_-]{300,700}$/.test(b))) return 'a blinded token is malformed';
  }
  if (r.kind === 'storage_redeem') {
    const tokens: unknown = r.body.tokens;
    if (!Array.isArray(tokens) || tokens.length === 0 || tokens.length > TOKEN_BATCH_MAX) return `redeem 1 to ${TOKEN_BATCH_MAX} tokens`;
    if (!(tokens as { nonce?: unknown; sig?: unknown }[]).every((t) => !!t && typeof t.nonce === 'string' && typeof t.sig === 'string')) return 'a token is malformed';
  }
  if (r.kind === 'storage_drop') {
    const cids: unknown = r.body.cids;
    if (!Array.isArray(cids) || cids.length === 0 || cids.length > STORAGE_BATCH_MAX || !(cids as unknown[]).every((c) => isCID(c))) return `a drop names 1 to ${STORAGE_BATCH_MAX} CIDs`;
  }
  return null;
}

/** Why `x` is not a good `kind` request at `now`, or null when it is. */
export async function storageRequestProblem(x: unknown, kind: StorageKind, now = Date.now()): Promise<string | null> {
  const r = x as StorageRequest | null;
  if (!r || typeof r !== 'object' || r.kind !== kind || typeof r.signer !== 'string' || typeof r.sig !== 'string' || !r.body) return 'not a storage request';
  if (r.body.v !== 1 || !ID.test(r.signer)) return 'not a storage request';
  if (!Number.isInteger(r.body.at) || Math.abs(now - r.body.at) > STORAGE_REQUEST_TTL_MS) return 'the request is too old; check the device clock and try again';
  const shape = shapeProblem(r);
  if (shape) return shape;
  if (!(await verifyObject(r))) return 'the Ghost ID signature does not hold';
  return null;
}

// ── quota and accounting ────────────────────────────────────────────────────────────────────────────────────────

/** Testnet: 10 MB of hot cache + Filecoin per Ghost ID, free. */
export const TESTNET_FREE_BYTES = 10_000_000;
/** Mainnet: 1 GB of hot cache free on top of local storage. */
export const MAINNET_FREE_BYTES = 1_000_000_000;

// ── prices ──────────────────────────────────────────────────────────────────────────────────

/**
 * What space costs, in US dollars: hot $0.019 per GB-month (the hot cache, with Filecoin under it), cold $6.90 per
 * TiB-month (two Filecoin copies). Paid in test DRIVE at a nominal $0.01 on the testnet; the 3.69% network fee comes
 * on top, so the storage pool gets the whole price. The x402 facilitator settles no less than 1 test DRIVE.
 */
export const STORAGE_PRICES = { hotUsdPerGBMonth: 0.019, coldUsdPerTiBMonth: 6.9, feeBps: 369, tokenUsd: 0.01, minUnits: 10n ** 18n } as const;

export interface StorageQuote {
  readonly tier: StorageTier;
  readonly bytes: number;
  readonly months: number;
  readonly usd: number;
  /** What the storage pool gets, in base units of the 18-decimal token. */
  readonly netUnits: bigint;
  /** What the person pays: the price, the 3.69% fee taken from it by the facilitator, at least the minimum. */
  readonly grossUnits: bigint;
}

const TiB = 1024 ** 4;

/** The price of `bytes` in `tier` for `months` 30-day months. */
export function quoteStorage(tier: StorageTier, bytes: number, months: number): StorageQuote {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error('buy a positive number of bytes');
  if (!Number.isInteger(months) || months < 1 || months > 36) throw new Error('buy 1 to 36 months');
  const p = STORAGE_PRICES;
  const usd = tier === 'hot' ? p.hotUsdPerGBMonth * (bytes / 1e9) * months : p.coldUsdPerTiBMonth * (bytes / TiB) * months;
  // exact in integers, one division: micro-dollars per unit × bytes × months, in token base units at the token price
  const ceil = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
  const microRate = BigInt(Math.round((tier === 'hot' ? p.hotUsdPerGBMonth : p.coldUsdPerTiBMonth) * 1e6));
  const unit = tier === 'hot' ? 1_000_000_000n : BigInt(TiB);
  const microToken = BigInt(Math.round(p.tokenUsd * 1e6));
  const netUnits = ceil(microRate * BigInt(bytes) * BigInt(months) * 10n ** 18n, unit * microToken);
  const gross = ceil(netUnits * 10_000n, BigInt(10_000 - p.feeBps));
  return { tier, bytes, months, usd, netUnits, grossUnits: gross > p.minUnits ? gross : p.minUnits };
}

export interface StorageUsage {
  readonly usedBytes: number;
  /** Of usedBytes: kept in the hot cache too, and only on Filecoin once packed. */
  readonly hotBytes: number;
  readonly coldOnlyBytes: number;
  readonly quotaBytes: number;
  readonly freeBytes: number;
  readonly purchasedBytes: number;
  readonly blocks: number;
}

export type StorageAdmitResult =
  | { readonly ok: true; readonly added: readonly StorageBlockRef[]; readonly addedBytes: number }
  | { readonly ok: false; readonly reason: 'quota'; readonly usedBytes: number; readonly quotaBytes: number; readonly needBytes: number };

/** One line of the broker's append-only log; replaying them in order rebuilds the ledger. */
export type LedgerEvent =
  | { readonly t: 'put'; readonly owner: string; readonly blocks: readonly StorageBlockRef[]; readonly tier?: StorageTier }
  | { readonly t: 'drop'; readonly owner: string; readonly cids: readonly string[] }
  /** Space bought: for `tier` (hot space holds anything, cold space cold blocks only) until `until` (ms); older grants are hot and open-ended. */
  | { readonly t: 'grant'; readonly owner: string; readonly bytes: number; readonly ref: string; readonly tier?: StorageTier; readonly until?: number }
  /** A Ghost ID had `bytes` worth of tokens signed blind: they count against its free bytes, wherever they are spent. */
  | { readonly t: 'issue'; readonly owner: string; readonly bytes: number };

interface Grant { readonly bytes: number; readonly tier: StorageTier; readonly until: number }

export interface StorageLedgerOptions { readonly freeBytes: number; readonly now?: () => number; readonly legacyFreeUntil?: number }

/**
 * Who keeps which block, and how much each Ghost ID may keep. A put is all or nothing: either every new block fits
 * the quota or none is taken. A block counts once per person however often it is sent; different people never
 * share blocks by design (per-person keys), but if they did each would pay for it and it lives while anyone keeps it.
 */
export class StorageLedger {
  private readonly owners = new Map<string, { blocks: Map<string, number>; cold: Set<string>; used: number; coldUsed: number; grants: Grant[]; issued: number; account: boolean }>();
  private readonly refs = new Map<string, number>();
  private readonly grants = new Set<string>();
  private readonly log: LedgerEvent[] = [];

  /**
   * `freeBytes`: what one Ghost ID gets free, as tokens or (until `legacyFreeUntil`, ms; default always) by signing
   * puts itself. A storage account (it redeemed a token) has no free bytes of its own: its quota is what it redeemed.
   */
  constructor(private readonly opts: StorageLedgerOptions) {}

  static replay(events: Iterable<LedgerEvent>, opts: StorageLedgerOptions): StorageLedger {
    const l = new StorageLedger(opts);
    for (const e of events) l.apply(e);
    return l;
  }

  /** The log so far, to append to disk; the ledger keeps it until the caller takes it. */
  events(): readonly LedgerEvent[] { return this.log; }

  private owner(id: string) {
    let o = this.owners.get(id);
    if (!o) { o = { blocks: new Map(), cold: new Set(), used: 0, coldUsed: 0, grants: [], issued: 0, account: false }; this.owners.set(id, o); }
    return o;
  }

  /** Free bytes `id` may still use by signing puts itself: none for an account, none after the window, less tokens taken. */
  freeOf(id: string): number {
    const o = this.owners.get(id);
    if (o?.account) return 0;
    if ((this.opts.now?.() ?? Date.now()) >= (this.opts.legacyFreeUntil ?? Number.POSITIVE_INFINITY)) return 0;
    return Math.max(0, this.opts.freeBytes - (o?.issued ?? 0));
  }

  /** Bytes of tokens a Ghost ID may still have issued: its free bytes, less what it keeps itself and took before. */
  issuable(id: string): number {
    const o = this.owners.get(id);
    if (o?.account) return 0;
    return Math.max(0, this.opts.freeBytes - (o?.issued ?? 0) - (o?.used ?? 0));
  }

  /** Records that `id` had `count` tokens issued; refuses past its allowance. */
  issue(id: string, count: number): void {
    const bytes = count * TOKEN_BYTES;
    if (!Number.isInteger(count) || count < 1 || bytes > this.issuable(id)) throw new Error('more tokens than this Ghost ID may have');
    this.apply({ t: 'issue', owner: id, bytes });
  }

  /** Whether a token's spend id was redeemed already (then it is refused). */
  spent(ref: string): boolean { return this.grants.has(ref); }

  /** Bought bytes still in their term, by tier. */
  private bought(id: string): { hot: number; cold: number } {
    const now = this.opts.now?.() ?? Date.now();
    let hot = 0; let cold = 0;
    for (const g of this.owners.get(id)?.grants ?? []) {
      if (g.until <= now) continue;
      if (g.tier === 'cold') cold += g.bytes; else hot += g.bytes;
    }
    return { hot, cold };
  }

  usage(id: string): StorageUsage {
    const o = this.owners.get(id);
    const b = this.bought(id);
    const purchased = b.hot + b.cold;
    const free = this.freeOf(id);
    return { usedBytes: o?.used ?? 0, hotBytes: (o?.used ?? 0) - (o?.coldUsed ?? 0), coldOnlyBytes: o?.coldUsed ?? 0, quotaBytes: free + purchased, freeBytes: free, purchasedBytes: purchased, blocks: o?.blocks.size ?? 0 };
  }

  /** Hot blocks may use the free space and bought hot space; cold blocks anything left. */
  private fits(id: string, hot: number, total: number): boolean {
    const b = this.bought(id);
    const free = this.freeOf(id);
    return hot <= free + b.hot && total <= free + b.hot + b.cold;
  }

  holders(cid: string): number { return this.refs.get(cid) ?? 0; }

  /** True while anyone keeping the block asked for it hot. */
  hotWanted(cid: string): boolean {
    for (const o of this.owners.values()) if (o.blocks.has(cid) && !o.cold.has(cid)) return true;
    return false;
  }

  /** Every block someone keeps, with its size. */
  *kept(): Iterable<StorageBlockRef> {
    const seen = new Set<string>();
    for (const o of this.owners.values()) {
      for (const [cid, size] of o.blocks) if (!seen.has(cid)) { seen.add(cid); yield { cid, size }; }
    }
  }

  /** The blocks one Ghost ID keeps, with their sizes. */
  blocksOf(id: string): ReadonlyMap<string, number> { return this.owners.get(id)?.blocks ?? new Map<string, number>(); }

  /** Bytes kept by everyone together, each block once. */
  totalBytes(): number { let n = 0; for (const b of this.kept()) n += b.size; return n; }

  /** Takes new blocks in `tier`; blocks this person already keeps move to `tier` without counting again. */
  admit(id: string, blocks: readonly StorageBlockRef[], tier: StorageTier = 'hot'): StorageAdmitResult {
    if (tier !== 'hot' && tier !== 'cold') throw new Error('a put tier is hot or cold');
    for (const b of blocks) {
      if (!b || typeof b.cid !== 'string' || !b.cid || !Number.isSafeInteger(b.size) || b.size < 1) throw new Error('a block reference is malformed');
    }
    const o = this.owner(id);
    const unique = blocks.filter((b, i) => blocks.findIndex((x) => x.cid === b.cid) === i);
    const added = unique.filter((b) => !o.blocks.has(b.cid));
    const moved = unique.filter((b) => o.blocks.has(b.cid) && o.cold.has(b.cid) !== (tier === 'cold'));
    const addedBytes = added.reduce((n, b) => n + b.size, 0);
    const { usedBytes, quotaBytes, hotBytes } = this.usage(id);
    const movedBytes = moved.reduce((n, b) => n + o.blocks.get(b.cid)!, 0);
    const hotAfter = tier === 'hot' ? hotBytes + addedBytes + movedBytes : hotBytes - movedBytes;
    if (!this.fits(id, hotAfter, usedBytes + addedBytes)) return { ok: false, reason: 'quota', usedBytes, quotaBytes, needBytes: addedBytes };
    const changed = [...added, ...moved.map((b) => ({ cid: b.cid, size: o.blocks.get(b.cid)! }))];
    if (changed.length) this.apply({ t: 'put', owner: id, tier, blocks: changed.map((b) => ({ cid: b.cid, size: b.size })) });
    return { ok: true, added, addedBytes };
  }

  /** Bytes freed: blocks this person did not keep are ignored. */
  drop(id: string, cids: readonly string[]): number {
    const o = this.owners.get(id);
    const kept = [...new Set(cids)].filter((c) => o?.blocks.has(c));
    if (!kept.length) return 0;
    const before = o!.used;
    this.apply({ t: 'drop', owner: id, cids: kept });
    return before - o!.used;
  }

  /**
   * Space bought, once per payment reference (a transaction hash), so a payment seen twice is not counted twice. Hot
   * space holds any block, cold space cold blocks only; it counts until `until`. When a term ends nothing kept is
   * deleted: the quota falls back and new blocks wait for space.
   */
  grant(id: string, bytes: number, ref: string, opts: { tier?: StorageTier; until?: number } = {}): void {
    if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error('a grant is a positive number of bytes');
    if (this.grants.has(ref)) throw new Error(`payment ${ref} was already counted`);
    this.apply({ t: 'grant', owner: id, bytes, ref, ...(opts.tier ? { tier: opts.tier } : {}), ...(opts.until !== undefined ? { until: opts.until } : {}) });
  }

  private apply(e: LedgerEvent): void {
    // A malformed event must not enter the ledger, live or on replay: a negative block size is quota credit
    // (usedBytes goes below zero and later puts fit past the quota), a NaN grant term never expires.
    if (e.t === 'put') {
      if (e.tier !== undefined && e.tier !== 'hot' && e.tier !== 'cold') throw new Error('a put tier is hot or cold');
      for (const b of e.blocks) {
        if (!b || typeof b.cid !== 'string' || !b.cid || !Number.isSafeInteger(b.size) || b.size < 1) throw new Error('a block reference is malformed');
      }
    } else if (e.t === 'issue') {
      if (!Number.isSafeInteger(e.bytes) || e.bytes < 1) throw new Error('an issue is a positive number of bytes');
    } else if (e.t === 'grant') {
      if (!Number.isSafeInteger(e.bytes) || e.bytes < 1) throw new Error('a grant is a positive number of bytes');
      if (e.tier !== undefined && e.tier !== 'hot' && e.tier !== 'cold') throw new Error('a grant tier is hot or cold');
      if (e.until !== undefined && e.until !== Number.POSITIVE_INFINITY && (!Number.isFinite(e.until) || e.until < 0)) throw new Error('a grant term ends at a real time');
    }
    const o = this.owner(e.owner);
    if (e.t === 'put') {
      const cold = e.tier === 'cold';
      for (const b of e.blocks) {
        if (!o.blocks.has(b.cid)) {
          o.blocks.set(b.cid, b.size); o.used += b.size;
          this.refs.set(b.cid, (this.refs.get(b.cid) ?? 0) + 1);
        }
        const size = o.blocks.get(b.cid)!;
        if (cold && !o.cold.has(b.cid)) { o.cold.add(b.cid); o.coldUsed += size; }
        if (!cold && o.cold.has(b.cid)) { o.cold.delete(b.cid); o.coldUsed -= size; }
      }
    } else if (e.t === 'drop') {
      for (const c of e.cids) {
        const size = o.blocks.get(c);
        if (size === undefined) continue;
        o.blocks.delete(c); o.used -= size;
        if (o.cold.delete(c)) o.coldUsed -= size;
        const n = (this.refs.get(c) ?? 1) - 1;
        if (n > 0) this.refs.set(c, n); else this.refs.delete(c);
      }
    } else if (e.t === 'issue') {
      o.issued += e.bytes;
    } else {
      if (this.grants.has(e.ref)) return;
      this.grants.add(e.ref);
      if (e.ref.startsWith('tok:')) o.account = true;
      o.grants.push({ bytes: e.bytes, tier: e.tier ?? 'hot', until: e.until ?? Number.POSITIVE_INFINITY });
    }
    this.log.push(e);
  }
}
