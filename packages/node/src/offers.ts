/**
 * Deal offers: /ghostdrive/deal-offer/1.0.0
 *
 * A data owner opens a StorageEscrow deal for a provider (status Open) and then tells the provider, over libp2p,
 * which data it covers. The provider accepts only after checking everything it can check without trusting the owner:
 *
 *   1. the escrow is the one this node serves, and the deal names this node's wallet and is still Open;
 *   2. the price per epoch is at least the provider's own price for the smallest size the deal can cover (from its
 *      on-chain segment count), and the stake is affordable: all before a single block is downloaded;
 *   3. it fetches (or rebuilds) every block, and their storage root and segment count equal the deal's on-chain values,
 *      and the price holds for the real size. A refusal at this step deletes the blocks the offer brought in.
 *
 * Only then does it post the stake, call acceptDeal and start proving. A lying owner costs the provider some
 * bandwidth, never a stake. One request per stream: → frame JSON offer, ← frame JSON reply.
 */

import type { ProofCommitment } from './providerGas.js';
import type { Libp2p, PeerId, Stream } from '@libp2p/interface';
import { lpStream } from '@libp2p/utils';
import { multiaddr } from '@multiformats/multiaddr';
import { z } from 'zod';
import type { Account, Address, Chain, PublicClient, Transport, WalletClient } from 'viem';
import { SEGMENT_SIZE, type ErasureLayout } from '@ghostdrive/protocol';
import { shardCidsOf, type ProviderDeal, type ProviderService } from './provider.js';
import { PROVIDER_ID_PROTOCOL, serveProviderId } from './endpointProof.js';

export const DEAL_OFFER_PROTOCOL = '/ghostdrive/deal-offer/1.0.0';
const MAX_FRAME = 4 * 1024 * 1024; // a layout lists every CID of the shard set: about 1 MB per 3 GB of data
const GiB = 1024 ** 3;

const cidList = z.array(z.string().min(1).max(128));
const layoutSchema = z.object({
  v: z.literal(1),
  k: z.number().int().min(1).max(255),
  m: z.number().int().min(0).max(255),
  stripes: z.array(z.object({ data: cidList, sizes: z.array(z.number().int().min(0)), parity: cidList })).min(1),
});
const offerSchema = z.object({
  v: z.literal(1),
  escrow: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  dealId: z.string().regex(/^\d{1,78}$/),
  shard: z.object({
    layout: layoutSchema, index: z.number().int().min(0),
    // a deal's own whitened copy of the shard (protocol replicas.ts): the CIDs it stores instead of the plain shard's
    replica: z.object({ v: z.literal(1), cids: z.array(z.string().min(1).max(200)).max(200_000) }).optional(),
    // zero segments after the shard's blocks (unlinkable pins: the deal's size is a bucket)
    pad: z.number().int().min(0).max(2 ** 26).optional(),
  }).optional(),
  cap: z.string().min(1).max(1000).optional(),
}).refine((o) => Boolean(o.shard) !== Boolean(o.cap), 'an offer names either a shard or a cap');

export type DealOffer = z.infer<typeof offerSchema>;
/** The refusals that pass on their own: low gas, a fetch that failed, an accept that did not go through. */
export const TEMPORARY_CODES = ['gas', 'fetch', 'accept'] as const;
export type TemporaryCode = (typeof TEMPORARY_CODES)[number];

export interface OfferReply {
  readonly accepted: boolean;
  readonly reason?: string;
  /**
   * A refusal that may pass soon (gas running low, a fetch that timed out, a reverted accept): ask again after this many
   * milliseconds instead of the owner's full cooldown. Absent = a hard refusal.
   */
  readonly retryAfterMs?: number;
  /** Why the refusal is temporary (with retryAfterMs): only these count as passing on their own. */
  readonly code?: TemporaryCode;
  readonly tx?: string;
}

/** How soon an owner may ask again after a temporary refusal. */
export const TEMPORARY_REFUSAL_MS = 10 * 60_000;

/**
 * The free question before any transaction: would this provider accept a deal on these terms now? Old providers do
 * not speak it (the owner then offers as before).
 */
export const DEAL_PREFLIGHT_PROTOCOL = '/ghostdrive/deal-preflight/1.0.0';
const uint = z.string().regex(/^\d{1,40}$/);
const preflightSchema = z.object({
  v: z.literal(1), escrow: z.string().regex(/^0x[0-9a-fA-F]{40}$/), token: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  segmentCount: z.number().int().min(1).max(2 ** 40), epochs: uint, epochBlocks: uint, challenges: z.number().int(),
  pricePerEpoch: uint, stake: uint,
});
export type DealPreflight = z.infer<typeof preflightSchema>;
export interface PreflightReply {
  readonly ok: boolean;
  readonly reason?: string;
  /** A no that may pass on its own (gas): ask again after this many milliseconds. Absent on a hard no. */
  readonly retryAfterMs?: number;
}

const preflightReplySchema = z.object({
  ok: z.boolean(), reason: z.string().transform((r) => r.slice(0, 500)).optional(), retryAfterMs: z.number().finite().min(0).max(86_400_000).optional(),
});

/**
 * A provider's preflight answer as the owner may trust it: anything that is not a well-formed answer (garbage, null, a
 * number, a huge reason) is a temporary no, so a broken or hostile provider costs a retry, never a deal.
 */
export function parsePreflightReply(raw: unknown): PreflightReply {
  try {
    const r = preflightReplySchema.parse(typeof raw === 'string' ? JSON.parse(raw) : raw);
    return { ok: r.ok, ...(r.reason !== undefined ? { reason: r.reason } : {}), ...(!r.ok && r.retryAfterMs !== undefined ? { retryAfterMs: r.retryAfterMs } : {}) };
  } catch {
    return { ok: false, reason: 'malformed preflight reply', retryAfterMs: TEMPORARY_REFUSAL_MS };
  }
}

/** Asks `target` the preflight question; `{ unsupported: true }` when the provider predates it. */
export async function sendDealPreflight(
  node: Libp2p, target: string | PeerId, q: DealPreflight, timeoutMs = 20_000,
): Promise<PreflightReply | { readonly unsupported: true }> {
  const signal = AbortSignal.timeout(timeoutMs);
  let stream: Stream;
  try {
    stream = typeof target === 'string'
      ? await node.dialProtocol(multiaddr(target), DEAL_PREFLIGHT_PROTOCOL, { signal })
      : await node.dialProtocol(target, DEAL_PREFLIGHT_PROTOCOL, { signal });
  } catch (err) {
    const e = err as { name?: string; message?: string };
    if (/UnsupportedProtocol|protocol selection|could not negotiate|not supported/i.test(`${e.name ?? ''} ${e.message ?? ''}`)) return { unsupported: true };
    throw err;
  }
  const lp = lpStream(stream, { maxDataLength: MAX_FRAME });
  await lp.write(new TextEncoder().encode(JSON.stringify(q)), { signal });
  const reply = parsePreflightReply(new TextDecoder().decode((await lp.read({ signal })).subarray()));
  await stream.close().catch(() => undefined);
  return reply;
}

// ───────────────────────────── owner side ─────────────────────────────

/** Sends an offer to the provider at `target` (a multiaddr with /p2p/… or a peer id already known to the node). */
const offerReplySchema = z.object({
  accepted: z.boolean(), reason: z.string().transform((r) => r.slice(0, 500)).optional(), tx: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
  retryAfterMs: z.number().finite().min(0).max(86_400_000).optional(), code: z.string().max(32).optional(),
});

/**
 * A provider's offer reply as the owner may trust it, or null when it is not one. A retry hint is kept only with a
 * known temporary code: any other refusal is a hard one (it counts toward the wallet cap).
 */
export function parseOfferReply(raw: unknown): OfferReply | null {
  try {
    const r = offerReplySchema.parse(typeof raw === 'string' ? JSON.parse(raw) : raw);
    const temporary = !r.accepted && r.retryAfterMs !== undefined && (TEMPORARY_CODES as readonly string[]).includes(r.code ?? '');
    return {
      accepted: r.accepted, ...(r.reason !== undefined ? { reason: r.reason } : {}), ...(r.tx ? { tx: r.tx } : {}),
      ...(temporary ? { retryAfterMs: r.retryAfterMs!, code: r.code as TemporaryCode } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * The provider took the offer stream and then gave no reply (closed it, timed out, sent garbage): unlike a dial that
 * failed, this is the provider's doing.
 */
export class OfferNoReplyError extends Error {
  constructor(message: string) { super(message); this.name = 'OfferNoReplyError'; }
}

export async function sendDealOffer(node: Libp2p, target: string | PeerId, offer: DealOffer, timeoutMs = 120_000): Promise<OfferReply> {
  const signal = AbortSignal.timeout(timeoutMs);
  const stream = typeof target === 'string'
    ? await node.dialProtocol(multiaddr(target), DEAL_OFFER_PROTOCOL, { signal })
    : await node.dialProtocol(target, DEAL_OFFER_PROTOCOL, { signal });
  try {
    const lp = lpStream(stream, { maxDataLength: MAX_FRAME });
    await lp.write(new TextEncoder().encode(JSON.stringify(offer)), { signal });
    const reply = parseOfferReply(new TextDecoder().decode((await lp.read({ signal })).subarray()));
    if (!reply) throw new Error('malformed reply');
    await stream.close().catch(() => undefined);
    return reply;
  } catch (err) {
    stream.abort(err instanceof Error ? err : new Error(String(err)));
    throw new OfferNoReplyError(`no reply after the offer was delivered: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ───────────────────────────── provider side ─────────────────────────────

async function asyncFilter<T>(xs: readonly T[], f: (x: T) => Promise<boolean>): Promise<T[]> {
  const keep = await Promise.all(xs.map(f));
  return xs.filter((_, i) => keep[i]);
}

const ESCROW_ABI = [
  { type: 'function', name: 'BLOCK_SECONDS', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint64' }] },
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
  { type: 'function', name: 'acceptDeal', stateMutability: 'nonpayable', inputs: [{ name: 'id', type: 'uint256' }], outputs: [] },
] as const;
const ERC20_ABI = [
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
] as const;
const STATUS_OPEN = 0;
const STATUS_ACTIVE = 1;

export interface DealIntakeOptions {
  readonly node: Libp2p;
  readonly service: ProviderService;
  readonly publicClient: PublicClient;
  readonly walletClient: WalletClient<Transport, Chain | undefined, Account>;
  readonly escrow: Address;
  /** Lowest acceptable price per GiB (rounded up) per epoch, in token units. Default 0. */
  readonly minPricePerGiBEpoch?: bigint;
  /** Highest stake this node will post for one deal. Default: no deal that asks for a stake. */
  readonly maxStake?: bigint;
  /**
   * Settlement tokens this node accepts (e.g. USDC, DRIVE). Required: an offer in any other token is refused, because
   * a token chosen by the owner can be built to fail transfers or to be worthless.
   */
  readonly acceptedTokens: readonly Address[];
  /** Longest deal accepted, in epochs (default 100,000, the escrow's own limit). */
  readonly maxEpochs?: bigint;
  /** Called after a deal was accepted on-chain, e.g. to persist it in the provider config. */
  readonly onAccepted?: (deal: ProviderDeal, offer: DealOffer) => void | Promise<void>;
  /** Who runs this node (protocol cohorts.ts), told to owners so they keep at most m shards of a file with one operator. */
  readonly operator?: string;
  /** Why a new deal is refused for gas (providerGas.ts GasWatch.refusal), or null. */
  readonly gasRefusal?: (offer: ProofCommitment) => string | null;
  /** How soon an owner may ask again after a temporary refusal (default TEMPORARY_REFUSAL_MS; tests shorten it). */
  readonly temporaryRetryMs?: number;
  /** Re-reads the wallet before a preflight answer (GasWatch.refresh: read-only), so a top-up a minute ago is seen at once. */
  readonly refreshGas?: () => Promise<unknown>;
  /** First wait between reads of an accept whose receipt did not come (default 5 s, doubling to 1 min; tests shorten it). */
  readonly acceptRecheckMs?: number;
  /** How long such an accept is followed before it is given up as unsettled (default 1 h). */
  /** How long the node may not know the accept's transaction before it counts as dropped (default 10 min). */
  readonly acceptDroppedMs?: number;
  readonly acceptPatienceMs?: number;
  /** What the gas answer depends on (GasWatch: the balance last read): a cached preflight answer is dropped when it changes. */
  readonly gasStamp?: () => string;
  /** How long a preflight answer is reused for the same question from the same peer (default 15 s, like the gas reading). */
  readonly preflightCacheMs?: number;
  /** Preflights a minute per peer (default 6). */
  readonly preflightsPerPeerPerMinute?: number;
}

export class DealIntake {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly pendingAccepts = new Map<string, Promise<void>>();
  readonly stats = { offers: 0, accepted: 0, rejected: 0 };

  constructor(private readonly opts: DealIntakeOptions) {}

  async start(): Promise<void> {
    await this.opts.node.handle(DEAL_OFFER_PROTOCOL, (stream) => { void this.serve(stream); }, { maxInboundStreams: 8 });
    await this.opts.node.handle(DEAL_PREFLIGHT_PROTOCOL, (stream, connection) => { void this.servePreflight(stream, connection?.remotePeer?.toString() ?? 'unknown'); }, { maxInboundStreams: 16 });
    // Owners check that this endpoint is run by this wallet before they open a deal (endpointProof.ts).
    await serveProviderId(this.opts.node, this.opts.walletClient, this.opts.operator);
  }

  async stop(): Promise<void> {
    await this.opts.node.unhandle(DEAL_OFFER_PROTOCOL);
    await this.opts.node.unhandle(DEAL_PREFLIGHT_PROTOCOL);
    await this.opts.node.unhandle(PROVIDER_ID_PROTOCOL);
  }

  private async serve(stream: Stream): Promise<void> {
    const lp = lpStream(stream, { maxDataLength: MAX_FRAME });
    try {
      const raw = (await lp.read({ signal: AbortSignal.timeout(30_000) })).subarray();
      // One offer at a time: acceptances are transactions from one wallet, and nonces must not race.
      const reply = await (this.queue = this.queue.then(() => this.consider(raw), () => this.consider(raw))) as OfferReply;
      await lp.write(new TextEncoder().encode(JSON.stringify(reply)));
      await stream.close();
    } catch (err) {
      stream.abort(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private readonly preflightAt = new Map<string, number[]>();
  /**
   * 6 preflights a minute per peer (one owner placing several files in one pass asks a few at once). There is no limit
   * across peers: it would let strangers lock a real owner out, and an answer costs this node no chain read of its own
   * (the gas reading is shared and cached, answers are cached: see preflight). Over the limit: a temporary no.
   */
  allowPreflight(peer: string, now = Date.now()): boolean {
    const mine = (this.preflightAt.get(peer) ?? []).filter((t) => now - t < 60_000);
    if (mine.length >= (this.opts.preflightsPerPeerPerMinute ?? 6)) return false;
    mine.push(now);
    this.preflightAt.set(peer, mine);
    if (this.preflightAt.size > 4_096) for (const [k, ts] of this.preflightAt) if (ts.every((t) => now - t >= 60_000)) this.preflightAt.delete(k);
    return true;
  }

  /** Answers of the last 15 s by question: a flood of the same question costs one evaluation. */
  private readonly preflightAnswers = new Map<string, { at: number; reply: PreflightReply }>();

  private async servePreflight(stream: Stream, peer: string): Promise<void> {
    const lp = lpStream(stream, { maxDataLength: MAX_FRAME });
    try {
      const raw = (await lp.read({ signal: AbortSignal.timeout(30_000) })).subarray();
      const reply = !this.allowPreflight(peer)
        ? { ok: false, reason: 'too many preflights; ask again shortly', retryAfterMs: 60_000 }
        : await this.preflight(raw, peer).catch((err: unknown): PreflightReply => ({ ok: false, reason: err instanceof Error ? err.message : String(err), retryAfterMs: this.retryMs() }));
      await lp.write(new TextEncoder().encode(JSON.stringify(reply)));
      await stream.close();
    } catch (err) {
      stream.abort(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * Would this node accept a deal on these terms right now? Answered before the owner spends anything on chain: the
   * same checks as an offer's terms, against a freshly read wallet (a top-up a minute ago counts). A temporary no
   * (gas) names when to ask again; a hard no does not.
   */
  async preflight(raw: Uint8Array | string, peer = 'local'): Promise<PreflightReply> {
    let q: DealPreflight;
    try {
      q = preflightSchema.parse(JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)));
    } catch {
      return { ok: false, reason: 'malformed preflight' };
    }
    if (q.escrow.toLowerCase() !== this.opts.escrow.toLowerCase()) return { ok: false, reason: 'this node does not serve that escrow' };
    // per asking peer (one peer's answers are never another's), and only while this node's deals and wallet are as
    // they were (a new deal or a top-up changes the answer)
    const stamp = `${this.opts.service.dealIds?.length ?? 0}|${this.opts.gasStamp?.() ?? ''}`;
    const key = [peer, stamp, q.token.toLowerCase(), q.segmentCount, q.epochs, q.epochBlocks, q.challenges, q.pricePerEpoch, q.stake].join('|');
    const now = Date.now();
    const hit = this.preflightAnswers.get(key);
    const ttl = this.opts.preflightCacheMs ?? 15_000;
    if (hit && now - hit.at < ttl) return hit.reply;
    await this.opts.refreshGas?.().catch(() => undefined);
    const problem = await this.termsProblem({
      token: q.token as Address, epochs: BigInt(q.epochs), epochBlocks: BigInt(q.epochBlocks), challenges: q.challenges,
      stake: BigInt(q.stake), pricePerEpoch: BigInt(q.pricePerEpoch), minBytes: q.segmentCount * SEGMENT_SIZE,
    });
    const reply: PreflightReply = problem ? { ok: false, ...problem } : { ok: true };
    if (this.preflightAnswers.size >= 256) for (const [k, v] of this.preflightAnswers) if (now - v.at >= ttl || this.preflightAnswers.size >= 256) this.preflightAnswers.delete(k);
    this.preflightAnswers.set(key, { at: now, reply });
    return reply;
  }

  /** The checks an offer's on-chain terms must pass, shared by the offer and its free preflight. */
  private async termsProblem(t: {
    token: Address; epochs: bigint; epochBlocks: bigint; challenges: number; stake: bigint; pricePerEpoch: bigint;
    /** The deal's least size for the price floor; null leaves the price to the caller (an offer checks it per block). */
    minBytes: number | null;
  }): Promise<{ reason: string; retryAfterMs?: number; code?: TemporaryCode } | null> {
    if (!this.opts.acceptedTokens.some((x) => x.toLowerCase() === t.token.toLowerCase())) return { reason: `token ${t.token} is not accepted here` };
    if (t.epochs === 0n || t.epochs > (this.opts.maxEpochs ?? 100_000n)) return { reason: `deal length ${t.epochs} epochs is out of bounds` };
    // With drand on, epochs are seconds (30 s … 30 days); with it off, blocks (2 … 256, the blockhash reach).
    const byTime = await this.byTime();
    if (byTime ? t.epochBlocks < 30n || t.epochBlocks > 2_592_000n : t.epochBlocks < 2n || t.epochBlocks > 256n) {
      return { reason: `epoch length ${t.epochBlocks} ${byTime ? 'seconds' : 'blocks'} is out of bounds` };
    }
    if (t.challenges < 2 || t.challenges > 64) return { reason: `${t.challenges} challenges per epoch is out of bounds` };
    if (t.stake > (this.opts.maxStake ?? 0n)) return { reason: `stake ${t.stake} above this node's limit` };
    // a deal the wallet could not keep proving fails on its own after two missed epochs: refuse it up front
    const gas = this.opts.gasRefusal?.({ epochSeconds: Number(byTime ? t.epochBlocks : t.epochBlocks * 2n), challenges: t.challenges });
    if (gas) return { reason: gas, retryAfterMs: this.retryMs(), code: 'gas' };
    if (t.minBytes !== null) {
      const floor = (this.opts.minPricePerGiBEpoch ?? 0n) * BigInt(Math.max(1, Math.ceil(t.minBytes / GiB)));
      if (t.pricePerEpoch < floor) return { reason: `price ${t.pricePerEpoch} below ${floor} per epoch` };
    }
    return null;
  }

  /** Validates and, if everything checks out, accepts one offer. Exposed for tests and for a local API. */
  private retryMs(): number { return this.opts.temporaryRetryMs ?? TEMPORARY_REFUSAL_MS; }

  async consider(raw: Uint8Array | string): Promise<OfferReply> {
    this.stats.offers += 1;
    const reply = await this.check(raw).catch((err: unknown): OfferReply => ({ accepted: false, reason: (err instanceof Error ? err.message : String(err)).slice(0, 500) }));
    if (reply.accepted) this.stats.accepted += 1; else this.stats.rejected += 1;
    return reply;
  }

  /**
   * Follows an acceptDeal that was sent until it settles: 'active' once the deal is Active with this node, 'reverted'
   * when its receipt says so (and the deal is not Active), 'dropped' only when the transaction cannot be mined any more:
   * the account's nonce has moved past the transaction's (another transaction took it), or the node has not known the
   * transaction for `acceptDroppedMs` (10 min) of reads running. A read that fails is tried again, the wait growing
   * from `acceptRecheckMs` (5 s) to 1 min. Only after `acceptPatienceMs` (1 h: by then the owner has cancelled, so the
   * accept cannot land) is it 'unsettled'.
   */
  async acceptOutcome(dealId: bigint, tx: `0x${string}`, sentNonce?: number): Promise<'active' | 'reverted' | 'dropped' | 'unsettled'> {
    const { publicClient, escrow, walletClient } = this.opts;
    const notFound = (e: unknown) => /NotFound|not found|could not be found/i.test(`${(e as { name?: string })?.name ?? ''} ${(e as Error)?.message ?? ''}`);
    const active = async (): Promise<boolean> => {
      const d = await publicClient.readContract({ address: escrow, abi: ESCROW_ABI, functionName: 'deals', args: [dealId] });
      return d[13] === STATUS_ACTIVE && d[1].toLowerCase() === walletClient.account.address.toLowerCase();
    };
    const now = () => Date.now();
    const deadline = now() + (this.opts.acceptPatienceMs ?? 3_600_000);
    const droppedAfter = this.opts.acceptDroppedMs ?? 600_000;
    let gap = this.opts.acceptRecheckMs ?? 5_000;
    let nonce = sentNonce;
    let unseenSince: number | null = null;
    for (;;) {
      try {
        if (await active()) return 'active';
        const receipt = await publicClient.getTransactionReceipt({ hash: tx }).catch((e: unknown) => { if (notFound(e)) return null; throw e; });
        if (receipt) return receipt.status === 'success' || await active() ? 'active' : 'reverted';
        const seen = await publicClient.getTransaction({ hash: tx }).then((t) => t as { nonce?: number }, (e: unknown) => { if (notFound(e)) return null; throw e; });
        if (seen) { unseenSince = null; if (typeof seen.nonce === 'number') nonce = seen.nonce; }
        else unseenSince ??= now();
        // mined nonces past ours with no receipt for ours: another transaction took the nonce, ours can never land
        if (nonce !== undefined && (await publicClient.getTransactionCount({ address: walletClient.account.address, blockTag: 'latest' })) > nonce) {
          const late = await publicClient.getTransactionReceipt({ hash: tx }).catch(() => null);
          if (late) return late.status === 'success' || await active() ? 'active' : 'reverted';
          return await active() ? 'active' : 'dropped';
        }
        if (unseenSince !== null && now() - unseenSince >= droppedAfter) return await active() ? 'active' : 'dropped';
      } catch { /* a failed read: read again */ }
      if (now() >= deadline) return 'unsettled';
      await new Promise((r) => setTimeout(r, gap));
      gap = Math.min(gap * 2, 60_000);
    }
  }

  private timeMode: boolean | undefined;
  /** Whether this escrow measures epochs in seconds (drand on) — read once. */
  private async byTime(): Promise<boolean> {
    this.timeMode ??= (await this.opts.publicClient.readContract({ address: this.opts.escrow, abi: ESCROW_ABI, functionName: 'BLOCK_SECONDS' })) !== 0n;
    return this.timeMode;
  }

  private async check(raw: Uint8Array | string): Promise<OfferReply> {
    const { publicClient, walletClient, escrow, service } = this.opts;
    let offer: DealOffer;
    try {
      offer = offerSchema.parse(JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)));
    } catch {
      return { accepted: false, reason: 'malformed offer' };
    }
    if (offer.escrow.toLowerCase() !== escrow.toLowerCase()) return { accepted: false, reason: 'this node does not serve that escrow' };
    const dealId = BigInt(offer.dealId);
      // An accept for this deal was already sent and is being followed off-queue:
      // answer temporarily instead of preparing or accepting a second time.
      if (this.pendingAccepts.has(offer.dealId)) return { accepted: false, reason: 'acceptDeal already sent; awaiting settlement', retryAfterMs: this.retryMs(), code: 'accept' };
      if (service.dealIds.includes(dealId)) return { accepted: false, reason: 'deal already served here' };

    const d = await publicClient.readContract({ address: escrow, abi: ESCROW_ABI, functionName: 'deals', args: [dealId] });
    const [, provider, token, root, segmentCount, epochs, epochBlocks, , pricePerEpoch, stake, , , , status, challenges] = d;
    if (provider.toLowerCase() !== walletClient.account.address.toLowerCase()) return { accepted: false, reason: 'deal names another provider' };
    if (status !== STATUS_OPEN) return { accepted: false, reason: 'deal is not open' };
    const terms = await this.termsProblem({ token, epochs, epochBlocks, challenges, stake, pricePerEpoch, minBytes: null });
    if (terms) return { accepted: false, ...terms };

    const deal: ProviderDeal = offer.shard
      ? { dealId, shard: { layout: offer.shard.layout as ErasureLayout, index: offer.shard.index, ...(offer.shard.replica ? { replica: offer.shard.replica } : {}), ...(offer.shard.pad ? { pad: offer.shard.pad } : {}) } }
      : { dealId, cap: offer.cap! };
    const minPerGiB = this.opts.minPricePerGiBEpoch ?? 0n;
    // Every block is cut into SEGMENT_SIZE segments, the last one padded: so the data is at least
    // (segmentCount − blocks) × SEGMENT_SIZE bytes. Too cheap even for that size: refuse before downloading anything.
    let shardCids: string[] | null = null;
    try { if ('shard' in deal) shardCids = shardCidsOf(deal.shard); } catch { return { accepted: false, reason: 'invalid shard layout' }; }
    const minBytes = shardCids ? Math.max(0, (Number(segmentCount) - shardCids.length) * SEGMENT_SIZE) : 0;
    const floor = minPerGiB * BigInt(Math.max(1, Math.ceil(minBytes / GiB)));
    if (pricePerEpoch < floor) return { accepted: false, reason: `price ${pricePerEpoch} below ${floor} per epoch` };

    const before = shardCids ? new Set(await asyncFilter(shardCids, (cid) => service.local.has(cid))) : null;
    const refuse = async (reason: string, retryAfterMs?: number, code?: TemporaryCode): Promise<OfferReply> => {
      // Keep nothing a refused offer brought in (only blocks that were not here before are removed).
      if (shardCids && before) for (const cid of shardCids) if (!before.has(cid)) await service.local.delete(cid).catch(() => undefined);
      return { accepted: false, reason: reason.slice(0, 500), ...(retryAfterMs ? { retryAfterMs, ...(code ? { code } : {}) } : {}) };
    };
    let c: { root: string; segmentCount: number; bytes: number };
    // a fetch that failed (a peer unreachable, a timeout) may pass on the next try
    try { c = await service.prepare(deal); } catch (err) { return refuse(err instanceof Error ? err.message : String(err), this.retryMs(), 'fetch'); }
    if (`0x${c.root}`.toLowerCase() !== root.toLowerCase() || BigInt(c.segmentCount) !== segmentCount) {
      return refuse('blocks do not match the deal root');
    }
    const minPrice = minPerGiB * BigInt(Math.max(1, Math.ceil(c.bytes / GiB)));
    if (pricePerEpoch < minPrice) return refuse(`price ${pricePerEpoch} below ${minPrice} per epoch`);

    // a failed accept (simulation revert, too little gas, an RPC error, a mined revert) may pass on the next try
    let tx: `0x${string}` | undefined;
    let sentNonce: number | undefined;
    try {
      if (stake > 0n) {
        const approve = await walletClient.writeContract({ address: token, abi: ERC20_ABI, functionName: 'approve', args: [escrow, stake], chain: walletClient.chain });
        await publicClient.waitForTransactionReceipt({ hash: approve });
      }
      // the accept's nonce, so a later check can tell an accept still waiting from one another transaction replaced
      sentNonce = await (async () => publicClient.getTransactionCount({ address: walletClient.account.address, blockTag: 'pending' }))().catch(() => undefined);
      tx = await walletClient.writeContract({ address: escrow, abi: ESCROW_ABI, functionName: 'acceptDeal', args: [dealId], chain: walletClient.chain, ...(sentNonce !== undefined ? { nonce: sentNonce } : {}) });
      const receipt = await publicClient.waitForTransactionReceipt({ hash: tx });
      if (receipt.status !== 'success') return refuse('acceptDeal reverted', this.retryMs(), 'accept');
    } catch (err) {
      // The accept was sent but its receipt did not come (a timeout, an RPC error): it is followed until it settles,
      // and the blocks are kept meanwhile. Only an accept that was dropped or reverted, with the deal not Active, is
      // refused; an Active deal is served.
      if (tx) {
          // The accept is already sent and its nonce used: following it to
          // settlement (up to the accept patience) needs no queue slot, so
          // release the queue and answer temporarily. Blocks stay stored
          // while pending; a repeat offer for this deal is answered above
          // without a second accept.
          const follow = (async () => {
            try {
              const outcome = await this.acceptOutcome(dealId, tx, sentNonce);
              if (outcome === 'active') { service.addDeal(deal); await this.opts.onAccepted?.(deal, offer); }
              else await refuse('acceptDeal ' + outcome, this.retryMs(), 'accept');
            } catch { /* settlement follow-up must not surface as an unhandled rejection */ }
            finally { this.pendingAccepts.delete(offer.dealId); }
          })();
          this.pendingAccepts.set(offer.dealId, follow);
          return { accepted: false, reason: 'acceptDeal sent; awaiting settlement', retryAfterMs: this.retryMs(), code: 'accept', tx };
        }
      return refuse(`acceptDeal failed: ${(err instanceof Error ? err.message : String(err)).split('\n')[0]}`, this.retryMs(), 'accept');
    }
    service.addDeal(deal);
    await this.opts.onAccepted?.(deal, offer);
    return { accepted: true, tx };
  }
}
