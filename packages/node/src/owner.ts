/**
 * The data owner's side on disk: files handed to `ghostdrive store`, kept in <repo>/owner.json so the daemon's
 * ShardKeeper places and keeps their shards across restarts.
 *
 * owner.json holds the chain config, and for every stored file its erasure layout (CIDs only, no key), the deal terms
 * and the deal currently holding each shard. The owner's wallet key is never stored: GHOSTDRIVE_OWNER_KEY.
 */

import { createHash, randomBytes } from 'node:crypto';
import { open, readFile, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Address } from 'viem';
import type { ErasureLayout, ReplicaRecord } from '@ghostdrive/protocol';
import type { ProviderListing } from './market.js';
import type { KeeperMemory, ShardSet } from './replacement.js';
import type { DealWalletState } from './dealWallets.js';
import type { SetRepair } from './repair.js';

export interface StoredSet extends ShardSet {
  /** Stable id: a hash of the layout. */
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
  /** Pinning tier (docs/PINNING.md); absent for sets made with `ghostdrive store`. */
  readonly tier?: 'cold' | 'hot';
  /** Unpinned by the owner: deals run out and are not replaced. */
  paused?: boolean;
  /** Delegated repair (repair.ts): the RepairVault budget that keeps the pin repaired while the owner is away. */
  repair?: SetRepair;
}

export interface OwnerConfig {
  rpcUrl: string;
  escrow: Address;
  registry: Address;
  token: Address;
  /** LAN or dev networks only: providers may share an IP subnet (they still need distinct wallets and peers). */
  allowSameSubnet?: boolean;
  /** The pinned hot list: provider wallets with SSD storage (lower-case), allowed to hold hot pins. */
  hotProviders?: string[];
  /** Price of one payment token in US dollars, used to quote pins (a nominal price on testnet). */
  tokenUsd?: number;
  /** Most dollars one deal may escrow (tokenMeta.ts dealAmountProblem); default DEFAULT_MAX_DEAL_USD. */
  maxDealUsd?: number;
  /** Who runs which provider, as the owner knows it: wallet (lower-case) → operator label (protocol cohorts.ts). */
  cohorts?: Record<string, string>;
  /** Move shards off an operator that holds more than m of a file once other operators join (default on). */
  rebalanceCohorts?: boolean;
  /** Operators never chosen for a deal; absent: the test providers' (replacement.ts DEFAULT_EXCLUDED_OPERATORS). [] uses all. */
  excludeOperators?: string[];
  /** New pins are unlinkable (fresh deal wallets, bucketed size and term, spread deals): default on; false opts out. */
  unlinkable?: boolean;
  /** The deal wallet pool (dealWallets.ts): indexes, addresses and states, never keys. */
  dealWallets?: DealWalletState;
  /** RepairVault next to the escrow (contracts/RepairVault.sol): repairs while the owner is away. */
  repairVault?: Address;
  /** The keeper's refusal memory (replacement.ts KeeperMemory), so a restart does not forget who refused. */
  keeperMemory?: KeeperMemory;
  sets: StoredSet[];
}

interface ListingJson { address: Address; endpoint: string; stake: string; pricePerGiBEpoch: string; capacityGiB: number; region: string; operator?: string }
interface SetJson {
  id: string; name: string; createdAt: string; layout: ErasureLayout;
  terms: { epochs: string; epochBlocks: string; pricePerGiBEpoch: string; stake: string; challenges: number; token: Address; decimals?: number };
  deals: { index: number; dealId: string | null; provider: ListingJson | null; replica?: ReplicaRecord; wallet?: number; vault?: true }[];
  tier?: 'cold' | 'hot'; allowProviders?: string[]; paused?: boolean; uniqueReplicas?: 1; unlinkable?: boolean; repair?: SetRepair;
}
interface OwnerJson {
  rpcUrl: string; escrow: Address; registry: Address; token: Address; allowSameSubnet?: boolean;
  hotProviders?: string[]; tokenUsd?: number; maxDealUsd?: number; cohorts?: Record<string, string>; rebalanceCohorts?: boolean; excludeOperators?: string[];
  unlinkable?: boolean; dealWallets?: DealWalletState; repairVault?: Address; keeperMemory?: KeeperMemory; sets: SetJson[];
}

export const ownerFile = (repoPath: string): string => join(repoPath, 'owner.json');

/**
 * The chain settings of an `owner setup`, checked before owner.json is rewritten: the RPC is an http(s) URL
 * the daemon's http transport can dial, and escrow, registry, token (and the repair vault, when named) are
 * contract addresses, never the zero address. These used to be stored as given (the addresses only had to
 * parse), so a mistyped RPC or a zero escrow was saved as a move to a new escrow — unplacing every stored
 * file's shards — and only failed later, in the daemon.
 */
export function ownerSetup(
  rpc: string, escrow: string, registry: string, token: string, repairVault?: string,
): { rpcUrl: string; escrow: Address; registry: Address; token: Address; repairVault?: Address } {
  const rpcUrl = rpc.trim();
  let url: URL;
  try { url = new URL(rpcUrl); } catch { throw new Error(`--rpc is an http(s) JSON-RPC URL, got "${rpc}"`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`--rpc is an http(s) JSON-RPC URL, got "${rpc}"`);
  const address = (flag: string, value: string): Address => {
    if (!/^0x[0-9a-fA-F]{40}$/.test(value) || /^0x0{40}$/.test(value)) throw new Error(`${flag} is a contract address, got "${value}"`);
    return value as Address;
  };
  return {
    rpcUrl, escrow: address('--escrow', escrow), registry: address('--registry', registry), token: address('--token', token),
    ...(repairVault ? { repairVault: address('--repair-vault', repairVault) } : {}),
  };
}

/** Stable id of a set; a set of unique replicas (protocol replicas.ts) has its own, so a re-pin is a new set. */
export function setId(layout: ErasureLayout, uniqueReplicas = false): string {
  return createHash('sha256').update(JSON.stringify(layout)).update(uniqueReplicas ? '|ghostdrive/replica/v1' : '').digest('hex').slice(0, 16);
}

const listingToJson = (l: ProviderListing): ListingJson => ({
  address: l.address, endpoint: l.endpoint, stake: String(l.stake), pricePerGiBEpoch: String(l.pricePerGiBEpoch), capacityGiB: l.capacityGiB, region: l.region,
  ...(l.operator ? { operator: l.operator } : {}),
});
const listingFromJson = (l: ListingJson): ProviderListing => ({
  address: l.address, endpoint: l.endpoint, stake: BigInt(l.stake), pricePerGiBEpoch: BigInt(l.pricePerGiBEpoch), capacityGiB: l.capacityGiB, region: l.region,
  ...(l.operator ? { operator: l.operator } : {}),
});

export function toJson(cfg: OwnerConfig): OwnerJson {
  return {
    rpcUrl: cfg.rpcUrl, escrow: cfg.escrow, registry: cfg.registry, token: cfg.token,
    ...(cfg.allowSameSubnet ? { allowSameSubnet: true } : {}),
    ...(cfg.hotProviders ? { hotProviders: cfg.hotProviders } : {}),
    ...(cfg.tokenUsd ? { tokenUsd: cfg.tokenUsd } : {}),
    ...(cfg.maxDealUsd ? { maxDealUsd: cfg.maxDealUsd } : {}),
    ...(cfg.cohorts ? { cohorts: cfg.cohorts } : {}),
    ...(cfg.rebalanceCohorts === false ? { rebalanceCohorts: false } : {}),
    ...(cfg.excludeOperators ? { excludeOperators: [...cfg.excludeOperators] } : {}),
    ...(cfg.unlinkable === false ? { unlinkable: false } : {}),
    ...(cfg.dealWallets ? { dealWallets: cfg.dealWallets } : {}),
    ...(cfg.repairVault ? { repairVault: cfg.repairVault } : {}),
    ...(cfg.keeperMemory ? { keeperMemory: cfg.keeperMemory } : {}),
    sets: cfg.sets.map((s) => ({
      id: s.id, name: s.name, createdAt: s.createdAt, layout: s.layout,
      terms: {
        epochs: String(s.terms.epochs), epochBlocks: String(s.terms.epochBlocks), pricePerGiBEpoch: String(s.terms.pricePerGiBEpoch),
        stake: String(s.terms.stake), challenges: s.terms.challenges, token: s.terms.token,
        ...(s.terms.decimals !== undefined ? { decimals: s.terms.decimals } : {}),
      },
      deals: s.deals.map((d) => ({
        index: d.index, dealId: d.dealId === null ? null : String(d.dealId), provider: d.provider ? listingToJson(d.provider) : null,
        ...(d.replica ? { replica: d.replica } : {}), ...(d.wallet !== undefined ? { wallet: d.wallet } : {}), ...(d.vault ? { vault: true as const } : {}),
      })),
      ...(s.tier ? { tier: s.tier } : {}),
      ...(s.allowProviders ? { allowProviders: [...s.allowProviders] } : {}),
      ...(s.paused ? { paused: true } : {}),
      ...(s.uniqueReplicas ? { uniqueReplicas: 1 as const } : {}),
      ...(s.unlinkable ? { unlinkable: true } : {}),
      ...(s.repair ? { repair: s.repair } : {}),
    })),
  };
}

export function fromJson(j: OwnerJson): OwnerConfig {
  return {
    rpcUrl: j.rpcUrl, escrow: j.escrow, registry: j.registry, token: j.token,
    ...(j.allowSameSubnet ? { allowSameSubnet: true } : {}),
    ...(j.hotProviders ? { hotProviders: j.hotProviders } : {}),
    ...(j.tokenUsd ? { tokenUsd: j.tokenUsd } : {}),
    ...(j.maxDealUsd ? { maxDealUsd: j.maxDealUsd } : {}),
    ...(j.cohorts ? { cohorts: j.cohorts } : {}),
    ...(j.rebalanceCohorts === false ? { rebalanceCohorts: false } : {}),
    ...(Array.isArray(j.excludeOperators) ? { excludeOperators: j.excludeOperators.filter((x): x is string => typeof x === 'string') } : {}),
    ...(j.unlinkable === false ? { unlinkable: false } : {}),
    ...(j.dealWallets ? { dealWallets: j.dealWallets } : {}),
    ...(j.repairVault ? { repairVault: j.repairVault } : {}),
    ...(j.keeperMemory && typeof j.keeperMemory === 'object' ? { keeperMemory: j.keeperMemory } : {}),
    sets: j.sets.map((s) => ({
      id: s.id, name: s.name, createdAt: s.createdAt, layout: s.layout,
      terms: {
        epochs: BigInt(s.terms.epochs), epochBlocks: BigInt(s.terms.epochBlocks), pricePerGiBEpoch: BigInt(s.terms.pricePerGiBEpoch),
        stake: BigInt(s.terms.stake), challenges: s.terms.challenges, token: s.terms.token,
        ...(typeof s.terms.decimals === 'number' ? { decimals: s.terms.decimals } : {}),
      },
      deals: s.deals.map((d) => ({
        index: d.index, dealId: d.dealId === null ? null : BigInt(d.dealId), provider: d.provider ? listingFromJson(d.provider) : null,
        ...(d.replica ? { replica: d.replica } : {}), ...(d.wallet !== undefined ? { wallet: d.wallet } : {}), ...(d.vault ? { vault: true } : {}),
      })),
      ...(s.tier ? { tier: s.tier } : {}),
      ...(s.allowProviders ? { allowProviders: s.allowProviders } : {}),
      ...(s.paused ? { paused: true } : {}),
      ...(s.uniqueReplicas ? { uniqueReplicas: 1 as const } : {}),
      ...(s.unlinkable ? { unlinkable: true } : {}),
      ...(s.repair ? { repair: s.repair } : {}),
    })),
  };
}

/** The keeper's memory under another escrow or token: none (its refusals, caps and deals were the old escrow's). */
export function memoryForEscrow(cfg: Pick<OwnerConfig, 'escrow' | 'token' | 'keeperMemory'>, escrow: Address, token: Address): KeeperMemory | undefined {
  return cfg.escrow.toLowerCase() === escrow.toLowerCase() && cfg.token.toLowerCase() === token.toLowerCase() ? cfg.keeperMemory : undefined;
}

/**
 * The sets as they stand under another StorageEscrow: a deal id belongs to the escrow that opened it, so after a move
 * every shard is unplaced (its whitened replica too, which was made for that deal) and paid in the new token; the
 * keeper then places them under the new escrow. The same escrow keeps everything.
 */
export function setsForEscrow(cfg: Pick<OwnerConfig, 'escrow' | 'sets'>, escrow: Address, token: Address): { sets: StoredSet[]; moved: number } {
  if (cfg.escrow.toLowerCase() === escrow.toLowerCase()) return { sets: cfg.sets, moved: 0 };
  let moved = 0;
  const sets = cfg.sets.map((s) => {
    if (s.deals.some((d) => d.dealId !== null)) moved++;
    return { ...s, terms: { ...s.terms, token }, deals: s.deals.map((d) => ({ index: d.index, dealId: null, provider: null })) };
  });
  return { sets, moved };
}

export async function readOwnerConfig(repoPath: string): Promise<OwnerConfig | null> {
  try { return fromJson(JSON.parse(await readFile(ownerFile(repoPath), 'utf8')) as OwnerJson); } catch { return null; }
}

const held = new Map<string, Promise<void>>();
/**
 * A lock not renewed for `staleMs` belongs to a holder that died; holders renew every `renewMs`. A waiter gives up only
 * after `waitMs()`: longer than a stale lock plus a stale takeover guard (two `staleMs`) and some, so a waiter never
 * gives up just as a dead holder's lock becomes free to take. Mutable for tests.
 */
export const OWNER_LOCK = { staleMs: 60_000, renewMs: 10_000, waitMs(): number { return 2 * this.staleMs + Math.max(1_000, this.staleMs / 2); } };

async function lockAge(lock: string): Promise<number> {
  return stat(lock).then((st) => Date.now() - st.mtimeMs, () => 0);
}

/**
 * Removes a dead holder's lock. Takers queue on a second O_EXCL file, so one at a time re-checks that the lock is still
 * the stale one it saw (same token, still not renewed) before deleting it; a lock another process has just taken is
 * fresh and stays. A guard left by a taker that died within these few calls is cleared once it is stale too.
 */
async function takeOverStale(lock: string): Promise<boolean> {
  const guard = `${lock}.takeover`;
  const seen = await readFile(lock, 'utf8').catch(() => null);
  if (seen === null) return true;
  try {
    await (await open(guard, 'wx', 0o600)).close();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    if ((await lockAge(guard)) > OWNER_LOCK.staleMs) await unlink(guard).catch(() => undefined);
    return false;
  }
  try {
    const now = await readFile(lock, 'utf8').catch(() => null);
    if (now === seen && (await lockAge(lock)) > OWNER_LOCK.staleMs) await unlink(lock).catch(() => undefined);
    return true;
  } finally {
    await unlink(guard).catch(() => undefined);
  }
}

/**
 * The single writer of a repo's owner.json: one at a time in this process (a queue) and across processes (an O_EXCL
 * lock file holding the holder's own random token). The holder renews the file's time while it works, so only a dead
 * holder's lock goes stale; a stale lock is removed only if it still holds the token that was read as stale (compare,
 * then delete), and the holder deletes the lock at the end only if it still holds its own token. Every
 * read-modify-write of owner.json runs inside it (mutateOwnerConfig) and reads after taking it. Not re-entrant.
 */
export async function withOwnerLock<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
  const before = held.get(repoPath) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => { release = r; });
  held.set(repoPath, before.then(() => mine));
  await before;
  const lock = join(repoPath, 'owner.lock');
  const token = `${process.pid} ${randomBytes(8).toString('hex')}`;
  const ours = async (): Promise<boolean> => (await readFile(lock, 'utf8').catch(() => '')).trim() === token;
  let renew: NodeJS.Timeout | null = null;
  try {
    const giveUpAt = Date.now() + OWNER_LOCK.waitMs();
    for (;;) {
      try {
        const fh = await open(lock, 'wx', 0o600);
        try {
          await fh.writeFile(`${token}\n`);
          await fh.close();
        } catch (err) {
          // a lock file without our token would look like a live holder to everyone until it went stale
          await fh.close().catch(() => undefined);
          await unlink(lock).catch(() => undefined);
          throw err;
        }
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        if ((await lockAge(lock)) > OWNER_LOCK.staleMs && (await takeOverStale(lock))) continue;
        if (Date.now() > giveUpAt) throw new Error(`owner.json is held by another ghostdrive process (${lock})`);
        await new Promise((r) => setTimeout(r, 25 + Math.floor(Math.random() * 50)));
      }
    }
    renew = setInterval(() => { void utimes(lock, new Date(), new Date()).catch(() => undefined); }, OWNER_LOCK.renewMs);
    renew.unref();
    try { return await fn(); } finally {
      if (renew) clearInterval(renew);
      if (await ours()) await unlink(lock).catch(() => undefined);
    }
  } finally {
    release();
    if (held.get(repoPath) === undefined) held.delete(repoPath);
  }
}

/**
 * Read-modify-write of owner.json under the lock: `fn` gets the file as it is now (read after the lock was taken) and
 * returns the config to write, or null to write nothing. Never write a config read before an await outside the lock.
 */
export async function mutateOwnerConfig<T = void>(
  repoPath: string,
  fn: (cfg: OwnerConfig | null) => Promise<{ cfg: OwnerConfig; out: T } | null> | { cfg: OwnerConfig; out: T } | null,
): Promise<T | null> {
  return withOwnerLock(repoPath, async () => {
    const r = await fn(await readOwnerConfig(repoPath));
    if (!r) return null;
    await writeOwnerConfig(repoPath, r.cfg);
    return r.out;
  });
}

/** owner.json names another escrow or token than the one the daemon started with. */
export class OwnerMovedError extends Error {
  constructor() { super('owner setup moved the escrow; restart the daemon'); this.name = 'OwnerMovedError'; }
}

/**
 * The daemon's writer of owner.json (its keeper's sets, the deal wallet pool, the refusal memory): every write is
 * persistLiveSets with the caller's own fields; sets adopted from disk are handed to `adopted`. Once `owner setup` has
 * moved the escrow it stops for good: `moved` is told once and every later write does nothing.
 */
export function daemonOwnerWriter(repoPath: string, live: StoredSet[], base: OwnerConfig, hooks: { adopted?: (sets: StoredSet[]) => void; moved?: (message: string) => void } = {}) {
  let stopped = false;
  const stop = (message: string) => { if (stopped) return; stopped = true; hooks.moved?.(message); };
  return {
    get stopped(): boolean { return stopped; },
    /** Reads owner.json (no write) and stops when it names another escrow or token; true while all is well. */
    async check(): Promise<boolean> {
      if (stopped) return false;
      const disk = await readOwnerConfig(repoPath);
      if (disk && (disk.escrow.toLowerCase() !== base.escrow.toLowerCase() || disk.token.toLowerCase() !== base.token.toLowerCase())) stop(new OwnerMovedError().message);
      return !stopped;
    },
    async write(extra: () => Partial<OwnerConfig> = () => ({})): Promise<void> {
      if (stopped) return;
      try {
        const added = await persistLiveSets(repoPath, live, base, extra);
        if (added.length) hooks.adopted?.(added);
      } catch (err) {
        if (!(err instanceof OwnerMovedError)) throw err;
        stop(err.message);
      }
    },
  };
}

/**
 * The daemon's write of its live sets, under the lock: what the CLI or the API wrote first (new sets, unpins, reprices,
 * repair budgets) is adopted into the live sets before the write, so the keeper's state (deal ids, replicas, deal
 * wallets) lands without dropping a new pin or undoing an unpin. `extra` is the daemon's own fields (deal wallets).
 * Returns the sets adopted from disk.
 */
export async function persistLiveSets(repoPath: string, live: StoredSet[], base: OwnerConfig, extra: () => Partial<OwnerConfig> = () => ({})): Promise<StoredSet[]> {
  return withOwnerLock(repoPath, async () => {
    const disk = await readOwnerConfig(repoPath);
    // `owner setup` moved to another escrow or token while the daemon runs: its live deal ids belong to the old escrow,
    // and writing them would undo the move. Nothing is written; the daemon must restart.
    if (disk && (disk.escrow.toLowerCase() !== base.escrow.toLowerCase() || disk.token.toLowerCase() !== base.token.toLowerCase())) {
      throw new OwnerMovedError();
    }
    const added = disk ? adoptNewSets(live, disk.sets) : [];
    await writeOwnerConfig(repoPath, { ...(disk ?? base), ...extra(), sets: live });
    return added;
  });
}

/** Atomic: a crash mid-write never leaves a truncated owner.json (it is the only record of which deal holds which shard). */
export async function writeOwnerConfig(repoPath: string, cfg: OwnerConfig): Promise<void> {
  const tmp = `${ownerFile(repoPath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`; // two writers never share one
  await writeFile(tmp, `${JSON.stringify(toJson(cfg), null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, ownerFile(repoPath));
}

/**
 * Merges new sets from disk into the keeper's live list (a `ghostdrive store` while the daemon runs). Live sets win:
 * the keeper is the one changing their deals.
 */
export function adoptNewSets(live: StoredSet[], disk: readonly StoredSet[]): StoredSet[] {
  // An unpin written to disk reaches the live set: the only field that flows from disk into a known set.
  const pausedOnDisk = new Set(disk.filter((s) => s.paused).map((s) => s.id));
  for (const s of live) if (pausedOnDisk.has(s.id)) s.paused = true;
  // A reprice (`ghostdrive pin` again on a pin with no deal yet) is the other: new terms reach a set nothing was paid on.
  const byId = new Map(disk.map((s) => [s.id, s]));
  for (const s of live) {
    const d = byId.get(s.id);
    if (d && !s.deals.some((x) => x.dealId !== null) && (d.terms.decimals !== s.terms.decimals || d.terms.pricePerGiBEpoch !== s.terms.pricePerGiBEpoch)) {
      Object.assign(s, { terms: d.terms });
    }
  }
  // So does a repair budget opened or ended by `ghostdrive repair` while the daemon runs.
  const repairOnDisk = new Map(disk.flatMap((s) => (s.repair ? [[s.id, s.repair] as const] : [])));
  // A new budget replaces the live one; the same budget only brings an exit (the live copy holds the signed ticket).
  for (const s of live) {
    const r = repairOnDisk.get(s.id);
    if (!r) continue;
    if (!s.repair || s.repair.budgetId !== r.budgetId) s.repair = r;
    else if (r.exited) s.repair.exited = true;
  }
  const known = new Set(live.map((s) => s.id));
  const added = disk.filter((s) => !known.has(s.id));
  live.push(...added);
  return added;
}
