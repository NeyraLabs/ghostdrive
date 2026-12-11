/**
 * Provider market: find providers in ProviderRegistry, judge them by what StorageEscrow recorded about them, and pick
 * k + m of them for an erasure-coded deal so that no single machine or network can take out more than one shard, and no
 * operator cohort (protocol cohorts.ts) more than m.
 *
 *   reputation   from escrow events only (EpochProven, DealFailed), which providers cannot forge: reliability is
 *                (proven + 1) / (proven + 10·failed + 2), a Laplace estimate in which one failed deal cancels ten
 *                proven epochs.
 *   diversity    distinct wallet, distinct libp2p peer, distinct IPv4 /24 or IPv6 /48; at most `maxPerCohort` shards
 *                per operator cohort, new cohorts first; distinct regions first, repeated regions only when there are
 *                not enough. With `degrade`, a market too thin for the cohort rule still fills (the caller reports
 *                the risk); the machine and network rules never bend.
 *   order        reliability, then price, then stake.
 */

import type { Address, PublicClient } from 'viem';
import { subnetOf } from '@ghostdrive/swarm';
import { cohortOf, type CohortSources } from '@ghostdrive/protocol';

export interface ProviderListing {
  readonly address: Address;
  readonly endpoint: string;
  readonly stake: bigint;
  readonly pricePerGiBEpoch: bigint;
  readonly capacityGiB: number;
  /** Two-letter region, "ZZ" when unstated. */
  readonly region: string;
  /** The operator the provider declared over its authenticated provider-id stream (endpointProof.ts); off chain. */
  readonly operator?: string;
}

export interface Reputation {
  readonly proven: number;
  readonly failed: number;
}

export function reliability(r: Reputation | undefined): number {
  const proven = r?.proven ?? 0;
  const failed = r?.failed ?? 0;
  return (proven + 1) / (proven + 10 * failed + 2);
}

export function peerIdOf(endpoint: string): string | null {
  const m = /\/p2p\/([^/]+)$/.exec(endpoint);
  return m ? m[1]! : null;
}

export interface SelectOptions {
  /** How many providers (k + m). */
  readonly count: number;
  /** Size of one provider's shard set, to check capacity. */
  readonly shardGiB: number;
  readonly maxPricePerGiBEpoch?: bigint;
  /** Providers below this reliability are skipped (default 0.5: new providers pass, repeat failures do not). */
  readonly minReliability?: number;
  /** Providers already holding shards of this file: new picks must differ from them too (wallet, peer, subnet). */
  readonly avoid?: readonly ProviderListing[];
  /** Skip the subnet rule (private test networks where every node is on 127.0.0.1). Never set this in production. */
  readonly allowSameSubnet?: boolean;
  /** Where cohorts come from (protocol cohortOf); without it every wallet is its own cohort. */
  readonly cohorts?: CohortSources;
  /** The most shards of this file one cohort may hold, `avoid` included (protocol maxPerCohort). Default: no limit. */
  readonly maxPerCohort?: number;
  /** When the cohort rule cannot be met, fill anyway (the machine and network rules still hold). */
  readonly degrade?: boolean;
}

export class NotEnoughProvidersError extends Error {
  override readonly name = 'NotEnoughProvidersError';
  constructor(readonly wanted: number, readonly found: number) {
    super(`need ${wanted} independent providers, found ${found}`);
  }
}

/** Picks `count` independent providers, best first. Throws NotEnoughProvidersError when the market is too thin. */
export function selectProviders(
  listings: readonly ProviderListing[], reputation: ReadonlyMap<string, Reputation>, opts: SelectOptions,
): ProviderListing[] {
  const minRel = opts.minReliability ?? 0.5;
  const rep = (p: ProviderListing) => reputation.get(p.address.toLowerCase());
  const eligible = listings
    .filter((p) => peerIdOf(p.endpoint) !== null)
    .filter((p) => p.capacityGiB >= opts.shardGiB)
    .filter((p) => opts.maxPricePerGiBEpoch === undefined || p.pricePerGiBEpoch <= opts.maxPricePerGiBEpoch)
    .filter((p) => reliability(rep(p)) >= minRel)
    .sort((a, b) =>
      reliability(rep(b)) - reliability(rep(a))
      || (a.pricePerGiBEpoch < b.pricePerGiBEpoch ? -1 : a.pricePerGiBEpoch > b.pricePerGiBEpoch ? 1 : 0)
      || (b.stake > a.stake ? 1 : b.stake < a.stake ? -1 : 0));

  const chosen: ProviderListing[] = [];
  const wallets = new Set<string>();
  const peers = new Set<string>();
  const subnets = new Set<string>();
  const regions = new Set<string>();
  const perCohort = new Map<string, number>();
  const cohort = (p: ProviderListing) => cohortOf(p, opts.cohorts);
  const cap = opts.maxPerCohort ?? Infinity;
  for (const p of opts.avoid ?? []) {
    wallets.add(p.address.toLowerCase());
    const peer = peerIdOf(p.endpoint);
    if (peer) peers.add(peer);
    const subnet = subnetOf(p.endpoint);
    if (subnet !== null && !opts.allowSameSubnet) subnets.add(subnet);
    regions.add(p.region);
    perCohort.set(cohort(p), (perCohort.get(cohort(p)) ?? 0) + 1);
  }
  // pass rules, strictest first: a cohort not yet used, then a cohort under the cap, then (degrade) any cohort
  const take = (p: ProviderListing, distinctRegion: boolean, cohortLimit: number): boolean => {
    const wallet = p.address.toLowerCase();
    const peer = peerIdOf(p.endpoint)!;
    const subnet = opts.allowSameSubnet ? null : subnetOf(p.endpoint);
    if (wallets.has(wallet) || peers.has(peer) || (subnet !== null && subnets.has(subnet))) return false;
    if (distinctRegion && regions.has(p.region)) return false;
    const c = cohort(p);
    if ((perCohort.get(c) ?? 0) >= cohortLimit) return false;
    chosen.push(p);
    wallets.add(wallet); peers.add(peer); regions.add(p.region);
    perCohort.set(c, (perCohort.get(c) ?? 0) + 1);
    if (subnet !== null) subnets.add(subnet);
    return true;
  };
  const passes: [boolean, number][] = [[true, 1], [false, 1], [true, cap], [false, cap], ...(opts.degrade ? [[false, Infinity] as [boolean, number]] : [])];
  for (const [distinctRegion, cohortLimit] of passes) {
    for (const p of eligible) {
      if (chosen.length >= opts.count) break;
      take(p, distinctRegion, cohortLimit);
    }
  }
  if (chosen.length < opts.count) throw new NotEnoughProvidersError(opts.count, chosen.length);
  return chosen;
}

// ───────────────────────────── chain reads ─────────────────────────────

const REGISTRY_ABI = [
  {
    type: 'function', name: 'listedPage', stateMutability: 'view',
    inputs: [{ name: 'offset', type: 'uint256' }, { name: 'limit', type: 'uint256' }],
    outputs: [
      { name: 'addrs', type: 'address[]' },
      {
        name: 'info', type: 'tuple[]', components: [
          { name: 'endpoint', type: 'string' }, { name: 'stake', type: 'uint128' }, { name: 'pricePerGiBEpoch', type: 'uint128' },
          { name: 'capacityGiB', type: 'uint32' }, { name: 'region', type: 'bytes2' }, { name: 'registeredAt', type: 'uint64' },
          { name: 'exitAt', type: 'uint64' },
        ],
      },
    ],
  },
] as const;

const ESCROW_EVENTS_ABI = [
  {
    type: 'event', name: 'DealCreated', inputs: [
      { name: 'id', type: 'uint256', indexed: true }, { name: 'owner', type: 'address', indexed: true },
      { name: 'provider', type: 'address', indexed: true }, { name: 'root', type: 'bytes32', indexed: false },
      { name: 'segmentCount', type: 'uint64', indexed: false },
    ],
  },
  { type: 'event', name: 'EpochProven', inputs: [{ name: 'id', type: 'uint256', indexed: true }, { name: 'epoch', type: 'uint64', indexed: true }] },
  { type: 'event', name: 'DealFailed', inputs: [{ name: 'id', type: 'uint256', indexed: true }, { name: 'refundedToOwner', type: 'uint256', indexed: false }] },
] as const;

function regionText(b: `0x${string}`): string {
  const s = String.fromCharCode(parseInt(b.slice(2, 4), 16), parseInt(b.slice(4, 6), 16));
  return /^[A-Z]{2}$/.test(s) ? s : 'ZZ';
}

/** Every listed provider in the registry. */
export async function readListings(client: PublicClient, registry: Address, pageSize = 200n): Promise<ProviderListing[]> {
  const out: ProviderListing[] = [];
  for (let offset = 0n; ; offset += pageSize) {
    const [addrs, info] = await client.readContract({ address: registry, abi: REGISTRY_ABI, functionName: 'listedPage', args: [offset, pageSize] });
    addrs.forEach((address, i) => {
      const p = info[i]!;
      out.push({ address, endpoint: p.endpoint, stake: p.stake, pricePerGiBEpoch: p.pricePerGiBEpoch, capacityGiB: p.capacityGiB, region: regionText(p.region) });
    });
    if (BigInt(addrs.length) < pageSize) return out;
  }
}

/** StorageEscrow's public `deals` getter, for naming the provider of a deal created before the scan window. */
const ESCROW_DEALS_ABI = [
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
] as const;

/** How far back reputation looks when no start block is given: ~4.6 days on Base (2 s blocks). */
export const REPUTATION_WINDOW_BLOCKS = 200_000n;

/**
 * Reputation per provider (lower-case address) from StorageEscrow events. Public RPCs cap `eth_getLogs` ranges (200
 * blocks on sepolia.base.org, 50 000 on others), so the scan runs in chunks and halves the chunk whenever the RPC
 * refuses it, down to 100 blocks. `fromBlock` defaults to `latest − REPUTATION_WINDOW_BLOCKS`: reputation is recent
 * behaviour, not the chain's whole history.
 */
export async function readReputation(client: PublicClient, escrow: Address, fromBlock?: bigint, chunk = 10_000n): Promise<Map<string, Reputation>> {
  const latest = await client.getBlockNumber();
  let from = fromBlock ?? (latest > REPUTATION_WINDOW_BLOCKS ? latest - REPUTATION_WINDOW_BLOCKS : 0n);
  const logs: Awaited<ReturnType<typeof client.getContractEvents<typeof ESCROW_EVENTS_ABI>>> = [];
  let step = chunk;
  while (from <= latest) {
    const to = from + step - 1n > latest ? latest : from + step - 1n;
    try {
      logs.push(...await client.getContractEvents({ address: escrow, abi: ESCROW_EVENTS_ABI, fromBlock: from, toBlock: to }));
      from = to + 1n;
    } catch (err) {
      if (step <= 100n) throw err;
      step /= 2n;
    }
  }
  const providerOf = new Map<bigint, string>();
  const perDeal = new Map<bigint, { proven: number; failed: number }>();
  const bump = (id: bigint, key: 'proven' | 'failed') => {
    const r = perDeal.get(id) ?? { proven: 0, failed: 0 };
    r[key] += 1;
    perDeal.set(id, r);
  };
  for (const log of logs) {
    if (log.eventName === 'DealCreated') providerOf.set(log.args.id!, log.args.provider!.toLowerCase());
    else if (log.eventName === 'EpochProven') bump(log.args.id!, 'proven');
    else if (log.eventName === 'DealFailed') bump(log.args.id!, 'failed');
  }
  // A deal older than the window still proves epochs and can fail inside it, but its DealCreated is outside the
  // scan: name its provider from the escrow record, or that recent behaviour counts for nobody — established
  // providers look new and a fresh failure is invisible.
  const unknown = [...perDeal.keys()].filter((id) => !providerOf.has(id));
  for (let i = 0; i < unknown.length; i += 20) {
    await Promise.all(unknown.slice(i, i + 20).map(async (id) => {
      const deal = await client.readContract({ address: escrow, abi: ESCROW_DEALS_ABI, functionName: 'deals', args: [id] });
      const provider = deal[1].toLowerCase();
      if (!/^0x0+$/.test(provider)) providerOf.set(id, provider);
    }));
  }
  const rep = new Map<string, { proven: number; failed: number }>();
  for (const [id, counts] of perDeal) {
    const p = providerOf.get(id);
    if (!p) continue;
    const r = rep.get(p) ?? { proven: 0, failed: 0 };
    r.proven += counts.proven;
    r.failed += counts.failed;
    rep.set(p, r);
  }
  return rep;
}
