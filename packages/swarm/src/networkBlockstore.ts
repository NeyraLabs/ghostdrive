/**
 * Network-aware block store: local first, then the swarm.
 *
 * Misses are batched: every `get` that misses locally joins a want-list that is flushed a moment later, so a file
 * read with 32 chunks in flight asks a peer for 32 blocks on one stream instead of opening 32 streams (one round
 * trip each). Peers that served a block in the last seconds are asked first, peers that just answered "none of
 * these" last; within each group blocks are striped (rendezvous hashing per CID), the next peer in that order is the
 * fallback, and the DHT is asked last. The first block that verifies wins; every block we store or
 * fetch is announced to the DHT, so readers become seeders (BitTorrent-style).
 *
 * Multipath: every source that holds the file works at once. A miss goes to the source expected to deliver it
 * soonest (its measured time per block × the blocks already queued on it), so fast sources take more and a slow one
 * cannot hold the read back; misses leave in random order, so no source sees a file's blocks in sequence. A request
 * that runs past twice its expected time is hedged: its blocks are also asked of another source, the first copy
 * that verifies wins and the other request is cancelled. A source that sends a block failing its hash is dropped
 * for BAN_MS.
 */

import type { Libp2p, PeerId } from '@libp2p/interface';
import { CID } from 'multiformats/cid';
import type { Blockstore } from '@ghostdrive/protocol';
import { MAX_WANT, shuffled, type BlockExchange, type FetchOptions } from './exchange.js';

export interface NetworkBlockstoreOptions {
  /**
   * Max peers asked for one block before giving up on connected peers (then the DHT). Default 32: every connected
   * peer in practice. Want-lists are batched, so asking more peers is cheap, while a small fanout missed the one
   * holder whenever many unrelated peers were connected (in a measured run with 13 peers connected,
   * a fanout of 6 failed three of four fetches).
   */
  readonly fanout?: number;
  /** Total time budget for one block, in ms. */
  readonly timeoutMs?: number;
  /** Announce blocks to the DHT on put/fetch. */
  readonly provide?: boolean;
  /**
   * Want-list streams open to one peer at a time. Default 2: while both are busy, new misses pile up and leave as
   * one want-list when a stream frees, so a reader with 32 chunks in flight sends batches of ~16, not 32 streams.
   */
  readonly streamsPerPeer?: number;
  /** How long misses are collected before a want-list goes out, in ms. Default 0: the end of the current task. */
  readonly batchDelayMs?: number;
  /**
   * Called when the DHT accepted a provider record for a block. `fresh` is true for a block just written, false for
   * blocks already held (the periodic re-announce) or fetched from a peer (readers become seeders).
   */
  readonly onAnnounced?: (cid: string, fresh: boolean) => void;
}

/** The calls NetworkBlockstore makes on the exchange (BlockExchange; tests and benchmarks simulate it). */
export type BlockSource = Pick<BlockExchange, 'fetchManyFrom' | 'takeTransportFailure'> & Partial<Pick<BlockExchange, 'takeRejected'>>;

/** What one source delivered to this reader (observable in /v1/status and in dev). */
export interface SourceStats {
  readonly peer: string;
  readonly requests: number;
  readonly blocks: number;
  readonly bytes: number;
  /** Blocks that failed their hash. */
  readonly rejected: number;
  /** Time from a request to its first block, smoothed. */
  readonly ttfbMs: number | undefined;
  /** Time per block once flowing, smoothed: what the scheduler uses. */
  readonly msPerBlock: number | undefined;
  readonly banned: boolean;
}

export interface MultipathStats {
  /** Blocks also asked of a second source because the first was slow. */
  hedged: number;
  /** Hedged blocks that the second source delivered first. */
  hedgeWins: number;
  /** Requests cancelled because every block in them arrived from elsewhere. */
  cancelled: number;
  /** Sources dropped for sending a block that failed its hash. */
  banned: number;
}

/** Times one peer is asked again for a block after its connection broke mid-transfer. */
const RETRIES_PER_PEER = 3;
/**
 * A peer that served a block within this window is asked first for the next blocks: the blocks of one file are read
 * together, so the peer that just served one almost always holds the next. Measured through a public relay,
 * striping over every connected peer sent 18,384 requests for 4,146 blocks, most to peers without the file.
 */
const HOLDER_TTL_MS = 15_000;
/**
 * A peer that answered a want-list with none of the blocks is asked last (still before the DHT) for this long. Short,
 * so a peer that fetches the file meanwhile, or a new holder, is found again within seconds.
 */
const MISS_COOLDOWN_MS = 10_000;
/** A source that sent a block failing its hash is asked nothing for this long. */
const BAN_MS = 10 * 60_000;
/** A request is hedged after twice its expected time, but never before HEDGE_MIN_MS nor later than HEDGE_MAX_MS. */
const HEDGE_MIN_MS = 400;
const HEDGE_MAX_MS = 5000;
/** Blocks asked of a second source at once: enough for the tail of a read, not a doubled read. */
const MAX_HEDGED = 32;
/** Blocks a source not measured yet may have outstanding: enough to measure it, too few to stall a read on it. */
const SLOW_START = 4;
/** Smoothing of the per-source measurements (weight of the newest sample). */
const EWMA = 0.3;

interface Source {
  requests: number;
  blocks: number;
  bytes: number;
  rejected: number;
  ttfbMs: number | undefined;
  msPerBlock: number | undefined;
  /** Blocks asked of it and not yet answered. */
  queued: number;
  /** When it last delivered a block, or was asked while idle: a source with blocks queued and no progress since is stalling. */
  progress: number;
}

interface Request {
  readonly peer: string;
  readonly ctl: AbortController;
  readonly waiters: readonly Waiter[];
  done: boolean;
}

interface Waiter {
  readonly cid: string;
  readonly deadline: number;
  readonly promise: Promise<Uint8Array | undefined>;
  resolve(block: Uint8Array | undefined): void;
  /** Peers already asked, by id string. */
  readonly tried: Set<string>;
  /** Transport failures per peer: a peer whose connection broke is asked again, up to RETRIES_PER_PEER times. */
  readonly broken: Map<string, number>;
  /** Peers asked for it right now (two while hedged). */
  readonly inflight: Set<string>;
  readonly reqs: Set<Request>;
  /** Its request is slow: ask a second source on the next flush. */
  hedgeWanted: boolean;
  /** The second source asked, if it was hedged. */
  hedgePeer: string | undefined;
  /** On a DHT lookup right now. */
  dht: boolean;
  settled: boolean;
}

/** Ready for a source: not asked anywhere (or asked once and waiting for its hedge), not on the DHT. */
const idle = (w: Waiter): boolean => !w.dht && (w.inflight.size === 0 || (w.hedgeWanted && w.inflight.size === 1));

export class NetworkBlockstore implements Blockstore {
  private readonly fanout: number;
  private readonly timeoutMs: number;
  private readonly provideBlocks: boolean;
  private readonly streamsPerPeer: number;
  private readonly batchDelayMs: number;
  private readonly onAnnounced: ((cid: string, fresh: boolean) => void) | undefined;
  private readonly waiting = new Map<string, Waiter>();
  private readonly streams = new Map<string, number>();
  /** Peer id → when it last served a block. */
  private readonly holders = new Map<string, number>();
  /** Peer id → when it last answered a want-list with none of the blocks (and its connection was fine). */
  private readonly misses = new Map<string, number>();
  /** Peer id → when it sent a block that failed its hash. */
  private readonly banned = new Map<string, number>();
  private readonly src = new Map<string, Source>();
  private hedgedNow = 0;
  readonly multipath: MultipathStats = { hedged: 0, hedgeWins: 0, cancelled: 0, banned: 0 };
  private flushTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly node: Libp2p,
    private readonly local: Blockstore,
    private readonly exchange: BlockSource,
    options: NetworkBlockstoreOptions = {},
  ) {
    this.fanout = options.fanout ?? 32;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.provideBlocks = options.provide ?? true;
    this.streamsPerPeer = options.streamsPerPeer ?? 2;
    this.batchDelayMs = options.batchDelayMs ?? 0;
    this.onAnnounced = options.onAnnounced;
  }

  async put(cid: string, bytes: Uint8Array): Promise<void> {
    await this.local.put(cid, bytes);
    this.announce(cid, true);
  }

  async get(cid: string): Promise<Uint8Array | undefined> {
    let hit: Uint8Array | undefined;
    try {
      hit = await this.local.get(cid);
    } catch (err) {
      // A corrupt local copy (set aside by the verifying store) is a miss: a peer or the backup holds the good block.
      if ((err as Error | undefined)?.name !== 'BlockVerificationError') throw err; // by name: protocol may load twice
    }
    if (hit !== undefined) return hit;
    const pending = this.waiting.get(cid);
    if (pending) return pending.promise;
    let resolve!: (b: Uint8Array | undefined) => void;
    const promise = new Promise<Uint8Array | undefined>((r) => { resolve = r; });
    this.waiting.set(cid, {
      cid, deadline: Date.now() + this.timeoutMs, promise, resolve, tried: new Set(), broken: new Map(),
      inflight: new Set(), reqs: new Set(), hedgeWanted: false, hedgePeer: undefined, dht: false, settled: false,
    });
    this.scheduleFlush();
    return promise;
  }

  async has(cid: string): Promise<boolean> {
    return this.local.has(cid);
  }

  delete(cid: string): Promise<void> {
    return this.local.delete(cid);
  }

  keys(): AsyncIterable<string> {
    return this.local.keys();
  }

  /** Re-announce every local block (on start, and periodically). Returns how many were announced. */
  async reprovideAll(): Promise<number> {
    let n = 0;
    for await (const cid of this.local.keys()) {
      this.announce(cid, false);
      n += 1;
    }
    return n;
  }

  private announce(cid: string, fresh: boolean): void {
    if (!this.provideBlocks) return;
    void this.node.contentRouting.provide(CID.parse(cid), { signal: AbortSignal.timeout(30_000) })
      .then(() => { try { this.onAnnounced?.(cid, fresh); } catch { /* a listener never breaks announcing */ } }, () => undefined);
  }

  private flushQueued = false;

  private scheduleFlush(): void {
    if (this.flushQueued) return;
    this.flushQueued = true;
    const run = (): void => { this.flushQueued = false; this.flushTimer = undefined; this.flush(); };
    // A microtask runs after every `get` issued in the current task, so those misses share one want-list.
    if (this.batchDelayMs <= 0) queueMicrotask(run);
    else this.flushTimer = setTimeout(run, this.batchDelayMs);
  }

  /** What every source delivered to this reader so far. */
  sources(): SourceStats[] {
    const now = Date.now();
    return [...this.src].map(([peer, s]) => ({
      peer, requests: s.requests, blocks: s.blocks, bytes: s.bytes, rejected: s.rejected,
      ttfbMs: s.ttfbMs === undefined ? undefined : Math.round(s.ttfbMs),
      msPerBlock: s.msPerBlock === undefined ? undefined : Math.round(s.msPerBlock * 10) / 10,
      banned: this.isBanned(peer, now),
    }));
  }

  private source(key: string): Source {
    let s = this.src.get(key);
    if (!s) {
      if (this.src.size > 1024) for (const [k, v] of this.src) if (v.queued === 0) this.src.delete(k);
      s = { requests: 0, blocks: 0, bytes: 0, rejected: 0, ttfbMs: undefined, msPerBlock: undefined, queued: 0, progress: 0 };
      this.src.set(key, s);
    }
    return s;
  }

  private isBanned(key: string, now: number): boolean {
    const at = this.banned.get(key);
    if (at === undefined) return false;
    if (now - at < BAN_MS) return true;
    this.banned.delete(key);
    return false;
  }

  private async settle(w: Waiter, block: Uint8Array | undefined, from?: string): Promise<void> {
    if (w.settled) return;
    w.settled = true;
    if (this.waiting.get(w.cid) === w) this.waiting.delete(w.cid);
    if (w.hedgePeer !== undefined) {
      this.hedgedNow -= 1;
      if (block && from === w.hedgePeer) this.multipath.hedgeWins += 1;
    }
    // every request still out for this block now asks for nothing anyone waits on: cancel those that are all done
    for (const r of w.reqs) {
      // (a request whose own last block just arrived is finishing anyway: nothing to cancel)
      if (!r.done && r.peer !== from && r.waiters.every((x) => x.settled)) { r.done = true; r.ctl.abort(); this.multipath.cancelled += 1; }
    }
    if (block) {
      await this.local.put(w.cid, block).catch(() => undefined);
      this.announce(w.cid, false);
    }
    w.resolve(block);
  }

  /**
   * Hands every idle waiter (in random order) to the source expected to deliver it soonest, or to the DHT when no
   * source is left. A waiter that wants a hedge goes to a second source; a source at its stream limit takes nothing
   * until a stream frees.
   */
  private flush(): void {
    const now = Date.now();
    const peers = this.node.getPeers().filter((p) => !p.equals(this.node.peerId) && !this.isBanned(p.toString(), now));
    const byPeer = new Map<string, { peer: PeerId; waiters: Waiter[] }>();
    const planned = new Map<string, number>();
    const typical = this.typical();
    for (const w of shuffled([...this.waiting.values()])) {
      if (!idle(w)) continue;
      if (now > w.deadline) { void this.settle(w, undefined); continue; }
      const hedge = w.inflight.size > 0;
      if (hedge && this.hedgedNow >= MAX_HEDGED) continue;
      const untried = peers.filter((p) => !w.tried.has(p.toString()) && !w.inflight.has(p.toString()));
      // a hedge goes only to a source that served blocks moments ago: a peer that never served one holds the file
      // rarely, so hedging to it doubled the requests of a slow read with nothing gained (measured on CI runners:
      // 1.7 requests per block with ten unrelated peers connected)
      const fresh = hedge ? untried.filter((p) => { const t = this.holders.get(p.toString()); return t !== undefined && now - t < HOLDER_TTL_MS; }) : untried;
      if (w.tried.size >= this.fanout || fresh.length === 0) {
        // Nobody fresh to hedge to yet: keep wanting one, so a holder that serves a block moments later (and
        // the flush its completion schedules) can still take the hedge. Only the fanout cap ends the wanting.
        if (hedge) { if (w.tried.size >= this.fanout) w.hedgeWanted = false; continue; }
        w.dht = true;
        void this.fromDht(w);
        continue;
      }
      const next = this.pick(w.cid, fresh, now, planned, byPeer, typical);
      if (!next) continue; // the best source is at its stream limit: asked again when a stream frees up
      const key = next.toString();
      planned.set(key, (planned.get(key) ?? 0) + 1);
      if (hedge) { w.hedgeWanted = false; w.hedgePeer = key; this.hedgedNow += 1; this.multipath.hedged += 1; }
      else w.hedgeWanted = false; // a fresh request is not slow yet: a stale want must not hedge it at once
      const group = byPeer.get(key) ?? { peer: next, waiters: [] };
      byPeer.set(key, group);
      group.waiters.push(w);
      if (group.waiters.length >= MAX_WANT) {
        byPeer.delete(key);
        void this.wantFrom(group.peer, group.waiters);
      }
    }
    for (const g of byPeer.values()) void this.wantFrom(g.peer, g.waiters);
  }

  /**
   * The source for one block: not a recent "none of these" while another is left, and among the rest (recent holders
   * first on ties) the source expected to finish soonest — its first-block time + its time per block × (blocks queued
   * on it + 1), where a source that has blocks queued and has delivered nothing for a while counts as that slow. A
   * source not measured yet gets SLOW_START blocks (slow start), so a dead or slow one cannot take a large share before
   * anything is known; ties keep the rendezvous order (striping). When the best source is at its stream limit the
   * block waits for it instead of going to a worse one.
   */
  private pick(
    cid: string, fresh: readonly PeerId[], now: number, planned: ReadonlyMap<string, number>, open: ReadonlyMap<string, unknown>,
    typical: { ttfbMs: number; msPerBlock: number },
  ): PeerId | undefined {
    const ordered = this.order(cid, fresh, now);
    // a source that just answered "none of these" is asked only when no other is left; recent holders come first
    // in `ordered`, so they win ties, but a measured holder does not shut out the sources still being measured
    const tierOf = (p: PeerId): number => {
      const missed = this.misses.get(p.toString());
      return missed !== undefined && now - missed < MISS_COOLDOWN_MS ? 1 : 0;
    };
    let best: PeerId | undefined;
    let bestTier = Infinity;
    let bestEst = Infinity;
    let bestFull = false;
    for (const p of ordered) {
      const key = p.toString();
      // at its stream limit, unless this flush already has a want-list going to it that the block can join
      const s = this.src.get(key);
      const queued = (s?.queued ?? 0) + (planned.get(key) ?? 0);
      // slow start: a source not measured yet gets a few blocks until its first answer says how fast it is, and
      // counts as a typical source meanwhile (so a measured one does not take everything just by answering first)
      const measured = s?.ttfbMs !== undefined;
      const full = ((this.streams.get(key) ?? 0) >= this.streamsPerPeer && !open.has(key)) || (!measured && queued >= SLOW_START);
      const tier = tierOf(p);
      if (tier > bestTier) continue;
      const stall = s && s.queued > 0 ? now - s.progress : 0;
      const per = Math.max(s?.msPerBlock ?? (measured ? 0 : typical.msPerBlock), stall);
      const est = (s?.ttfbMs ?? typical.ttfbMs) + per * (queued + 1);
      if (tier < bestTier || est < bestEst) { best = p; bestTier = tier; bestEst = est; bestFull = full; }
    }
    // A busy fast source beats an idle slow one: the block waits for it rather than going somewhere worse.
    return bestFull ? undefined : best;
  }

  /** The median measured source (first-block time, time per block), or zeros before any is measured. */
  private typical(): { ttfbMs: number; msPerBlock: number } {
    const t: number[] = [];
    const b: number[] = [];
    for (const s of this.src.values()) {
      if (s.ttfbMs === undefined) continue;
      t.push(s.ttfbMs);
      b.push(s.msPerBlock ?? 0);
    }
    const mid = (xs: number[]): number => xs.sort((x, y) => x - y)[Math.floor(xs.length / 2)] ?? 0;
    return { ttfbMs: mid(t), msPerBlock: mid(b) };
  }

  /** The fastest measured source's time for one block (first block + one more), or HEDGE_MIN_MS before any is measured. */
  private bestBlockMs(): number {
    let best = Infinity;
    for (const s of this.src.values()) if (s.ttfbMs !== undefined) best = Math.min(best, s.ttfbMs + (s.msPerBlock ?? 0));
    return Number.isFinite(best) ? best : HEDGE_MIN_MS;
  }

  private async wantFrom(peer: PeerId, waiters: Waiter[]): Promise<void> {
    const key = peer.toString();
    const s = this.source(key);
    const req: Request = { peer: key, ctl: new AbortController(), waiters, done: false };
    this.streams.set(key, (this.streams.get(key) ?? 0) + 1);
    s.requests += 1;
    // first-block time is only measured on an idle source: behind another request it would count that request too
    const idleSource = s.queued === 0;
    if (idleSource) s.progress = Date.now();
    s.queued += waiters.length;
    for (const w of waiters) { w.inflight.add(key); w.tried.add(key); w.reqs.add(req); }
    const started = Date.now();
    let last = started;
    let delivered = 0;
    // Blocks still missing after three times the best source's time for one block are also asked of another source.
    const hedgeTimer = setTimeout(() => {
      let any = false;
      for (const w of waiters) if (!w.settled && w.inflight.size === 1 && w.hedgePeer === undefined) { w.hedgeWanted = true; any = true; }
      if (any) this.scheduleFlush();
    }, Math.min(HEDGE_MAX_MS, Math.max(HEDGE_MIN_MS, 3 * this.bestBlockMs())));
    const byCid = new Map(waiters.map((w) => [w.cid, w]));
    const onBlock: NonNullable<FetchOptions['onBlock']> = (cid, block) => {
      const now = Date.now();
      if (delivered === 0) {
        if (idleSource || s.ttfbMs === undefined) s.ttfbMs = s.ttfbMs === undefined ? now - started : s.ttfbMs + EWMA * (now - started - s.ttfbMs);
      } else s.msPerBlock = s.msPerBlock === undefined ? now - last : s.msPerBlock + EWMA * (now - last - s.msPerBlock);
      last = now;
      s.progress = now;
      delivered += 1;
      s.queued = Math.max(0, s.queued - 1);
      s.blocks += 1;
      s.bytes += block.length;
      const w = byCid.get(cid);
      if (w) { byCid.delete(cid); void this.settle(w, block, key); }
    };
    try {
      const budget = Math.max(1000, Math.min(...waiters.map((w) => w.deadline)) - Date.now());
      const got = await this.exchange.fetchManyFrom(peer, waiters.map((w) => w.cid), budget, { signal: req.ctl.signal, onBlock });
      // an exchange that does not report blocks as they arrive: count them now
      for (const [cid, block] of got) if (byCid.has(cid)) onBlock(cid, block);
      const lied = this.exchange.takeRejected?.(peer) ?? 0;
      const broke = this.exchange.takeTransportFailure(peer);
      const now = Date.now();
      if (lied > 0) {
        s.rejected += lied;
        this.banned.set(key, now);
        this.holders.delete(key);
        this.multipath.banned += 1;
      } else if (got.size > 0 || delivered > 0) { this.holders.set(key, now); this.misses.delete(key); }
      else if (!broke && !req.ctl.signal.aborted) this.misses.set(key, now);
      if (req.ctl.signal.aborted && delivered < waiters.length) {
        // cancelled because the others were faster: this source is at least this slow per block
        const slow = (now - started) / Math.max(1, delivered + 1);
        s.msPerBlock = Math.max(s.msPerBlock ?? 0, slow);
      }
      if (this.holders.size + this.misses.size > 1024) this.forgetOldHints(now);
      for (const w of waiters) {
        w.inflight.delete(key);
        w.reqs.delete(req);
        if (w.settled) continue;
        // The peer did not say "not found": its connection broke (a relayed circuit rebuilt). Ask it again.
        if (broke) {
          const n = (w.broken.get(key) ?? 0) + 1;
          w.broken.set(key, n);
          if (n <= RETRIES_PER_PEER) w.tried.delete(key);
        }
        if (w.hedgePeer === key) {
          w.hedgePeer = undefined;
          this.hedgedNow -= 1;
          // The hedge came back without the block while the first request is still out: want another hedge
          // (the flush in `finally` asks the next fresh holder), instead of waiting on the slow source alone.
          if (w.inflight.size > 0) w.hedgeWanted = true;
        }
        // this peer again, the next peer, or the DHT, on the next flush
      }
    } catch {
      for (const w of waiters) { w.inflight.delete(key); w.reqs.delete(req); }
    } finally {
      clearTimeout(hedgeTimer);
      req.done = true;
      s.queued = Math.max(0, s.queued - (waiters.length - delivered));
      this.streams.set(key, (this.streams.get(key) ?? 1) - 1);
      if ([...this.waiting.values()].some(idle)) this.scheduleFlush();
    }
  }

  /**
   * The order peers are asked for one block: peers that served recently (striped among themselves), then peers with no
   * recent miss, then peers that just answered "none of these" — every peer stays in the list, so the fanout still
   * reaches the one holder when the hints are wrong.
   */
  order(cid: string, peers: readonly PeerId[], now = Date.now()): PeerId[] {
    const holders: PeerId[] = [];
    const others: PeerId[] = [];
    const cooled: PeerId[] = [];
    for (const p of peers) {
      const key = p.toString();
      const served = this.holders.get(key);
      const missed = this.misses.get(key);
      if (served !== undefined && now - served < HOLDER_TTL_MS) holders.push(p);
      else if (missed !== undefined && now - missed < MISS_COOLDOWN_MS) cooled.push(p);
      else others.push(p);
    }
    return [...rendezvousOrder(cid, holders), ...rendezvousOrder(cid, others), ...rendezvousOrder(cid, cooled)];
  }

  private forgetOldHints(now: number): void {
    for (const [k, t] of this.holders) if (now - t >= HOLDER_TTL_MS) this.holders.delete(k);
    for (const [k, t] of this.misses) if (now - t >= MISS_COOLDOWN_MS) this.misses.delete(k);
  }

  /** Last resort for one block: providers from the DHT, striped like connected peers. */
  private async fromDht(w: Waiter): Promise<void> {
    try {
      const providers: PeerId[] = [];
      const signal = AbortSignal.timeout(Math.max(1000, w.deadline - Date.now()));
      for await (const prov of this.node.contentRouting.findProviders(CID.parse(w.cid), { signal })) {
        if (prov.id.equals(this.node.peerId) || w.tried.has(prov.id.toString())) continue;
        if (prov.multiaddrs.length > 0) await this.node.peerStore.merge(prov.id, { multiaddrs: prov.multiaddrs }).catch(() => undefined);
        providers.push(prov.id);
        if (providers.length >= this.fanout) break;
      }
      for (const p of rendezvousOrder(w.cid, providers)) {
        if (Date.now() > w.deadline) break;
        w.tried.add(p.toString());
        if (w.settled) return;
        const block = (await this.exchange.fetchManyFrom(p, [w.cid], Math.max(1000, w.deadline - Date.now()))).get(w.cid);
        if (block) { await this.settle(w, block, p.toString()); return; }
      }
    } catch {
      // DHT lookups time out routinely on small networks
    }
    w.dht = false;
    if (w.inflight.size === 0) await this.settle(w, undefined);
  }
}

/** Highest-random-weight order: stable per (cid, peer), different across cids, so load spreads evenly. */
export function rendezvousOrder(cid: string, peers: readonly PeerId[]): PeerId[] {
  const score = (p: PeerId): number => {
    const key = `${cid}|${p.toString()}`;
    let h = 2166136261;
    for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619) >>> 0;
    return h;
  };
  return [...peers].sort((a, b) => score(b) - score(a));
}
