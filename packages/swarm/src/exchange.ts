/**
 * Block exchange protocol.
 *
 *   /ghostdrive/block/1.1.0   want-lists, pipelined (the default since 2026-10-16):
 *     → frame: UTF-8 CID strings separated by "\n" (at most MAX_WANT)
 *     ← one frame per CID, in request order: status byte ‖ block bytes
 *   /ghostdrive/block/1.0.0   one block per stream (kept so older peers can still be read and served):
 *     → frame: UTF-8 CID string
 *     ← frame: status byte ‖ block bytes
 *   status 0 = found, 1 = not found, 2 = rate limited
 *
 * Frames are unsigned-varint length-prefixed. The requester always verifies sha-256(block) == CID, so a
 * peer can waste our time but can never make us accept wrong bytes. Want-lists matter on real links: one stream
 * per block cost a round trip per block (a 100 MB file was ~400 round trips); a want-list of 32 costs one.
 */

import type { Libp2p, PeerId, Stream } from '@libp2p/interface';
import { lpStream } from '@libp2p/utils';
import { openStream } from './streams.js';
import { isCID, verifyBlock, type Blockstore } from '@ghostdrive/protocol';

export const BLOCK_PROTOCOL = '/ghostdrive/block/1.0.0';
export const BLOCK_PROTOCOL_V11 = '/ghostdrive/block/1.1.0';
export const MAX_BLOCK_BYTES = 256 * 1024;
/** CIDs per want-list request. */
export const MAX_WANT = 64;
const MAX_FRAME = MAX_BLOCK_BYTES + 16;
/** A want frame: MAX_WANT CIDs of ~60 characters plus separators. */
const MAX_WANT_FRAME = MAX_WANT * 80;
/** Blocks read ahead of the one being written, per want-list stream. */
const SERVE_AHEAD = 4;

export enum BlockStatus { Found = 0, NotFound = 1, RateLimited = 2 }

export interface ExchangeStats {
  /** Requests answered "not found" because the peer is a device the person revoked. */
  refused?: number;
  served: number;
  servedBytes: number;
  fetched: number;
  fetchedBytes: number;
  rejected: number;
  /** Requests answered RateLimited (per-peer window or global concurrency cap). */
  limited: number;
  /** Streams this peer opened to ask for blocks (one per want-list, or one per block on the old protocol). */
  requests: number;
  /** Blocks asked for across all requests (a want-list of 32 counts 32): the measure of wasted asks. */
  wanted: number;
}

/**
 * Fixed-window per-peer limiter: enough to stop a single peer from hammering the disk.
 *
 * The window map is bounded, but a flood of fresh peer ids must neither wipe every
 * live window (that would hand an over-limit peer a fresh budget, #19) nor lock
 * genuine new peers out while the map is full (the objection that closed #78).
 * So when a new peer arrives at a full map, expired windows go first; if every
 * slot is still live, the window with the smallest count is evicted (oldest first
 * on a tie) and the new peer takes its place. Flood windows sit at count 1, so
 * they evict each other long before a busy window is touched — and evicting a
 * window with count C first requires filling the map with windows of count >= C,
 * which costs the flooder at least as many requests as the budget it could win.
 */
export class PeerLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly maxWindows = 10_000,
  ) {}
  allow(peer: string): boolean {
    const now = Date.now();
    const w = this.windows.get(peer);
    if (!w || now - w.start >= this.windowMs) {
      if (!w && this.windows.size >= this.maxWindows) this.makeRoom(now);
      this.windows.set(peer, { start: now, count: 1 });
      return true;
    }
    w.count += 1;
    return w.count <= this.max;
  }
  /** Free one slot for a new peer without forgetting a busy live window. */
  private makeRoom(now: number): void {
    let victim: string | undefined;
    let victimCount = Infinity;
    let victimStart = Infinity;
    for (const [peer, w] of this.windows) {
      if (now - w.start >= this.windowMs) {
        this.windows.delete(peer);
        continue;
      }
      if (w.count < victimCount || (w.count === victimCount && w.start < victimStart)) {
        victim = peer;
        victimCount = w.count;
        victimStart = w.start;
      }
    }
    if (this.windows.size >= this.maxWindows && victim !== undefined) this.windows.delete(victim);
  }
}

/** How one want-list is fetched: cancelled by `signal`, and each verified block reported as soon as it arrives. */
export interface FetchOptions {
  readonly signal?: AbortSignal;
  readonly onBlock?: (cid: string, block: Uint8Array) => void;
}

/** A copy of `items` in random order (Fisher–Yates on crypto randomness when there is any). */
export function shuffled<T>(items: readonly T[]): T[] {
  const out = [...items];
  const rnd = new Uint32Array(out.length);
  try { for (let o = 0; o < rnd.length; o += 16_384) globalThis.crypto.getRandomValues(rnd.subarray(o, o + 16_384)); } catch { for (let i = 0; i < rnd.length; i++) rnd[i] = Math.floor(Math.random() * 2 ** 32); }
  for (let i = out.length - 1; i > 0; i--) {
    const j = rnd[i]! % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export interface BlockExchangeOptions {
  readonly maxRequestsPer10s?: number;
  readonly maxConcurrentServes?: number;
  /** Protocols to serve. Default both; tests pass [BLOCK_PROTOCOL] to act as an older peer. */
  readonly protocols?: readonly string[];
  /** Called each time a block of ours is sent to a peer (after the rate limit, only for blocks we hold). */
  readonly onServed?: (peer: string, cid: string, bytes: number) => void;
  /** Peers this device serves nothing to (devices the person revoked); also settable later as `refuse`. */
  readonly refuse?: (peer: string) => boolean;
}

export class BlockExchange {
  readonly stats: ExchangeStats = { served: 0, servedBytes: 0, fetched: 0, fetchedBytes: 0, rejected: 0, limited: 0, requests: 0, wanted: 0 };
  private readonly limiter: PeerLimiter;
  /** Block reads from the local store in progress, across all peers. */
  private inflight = 0;
  private readonly maxConcurrentServes: number;
  private readonly protocols: readonly string[];
  private readonly onServed: ((peer: string, cid: string, bytes: number) => void) | undefined;
  /** Peers whose last request broke in transport (see takeTransportFailure). */
  private readonly transportFailed = new Set<string>();
  /** Peers that refused the want-list protocol; they are asked one block per stream. */
  private readonly legacy = new Set<string>();
  /** Blocks per peer that failed verification since the caller last asked (see takeRejected). */
  private readonly lied = new Map<string, number>();
  /**
   * Peers served nothing, as if we held none of their blocks (devices the person revoked). A revoked device still
   * learns new document heads from sealed presence entries, but the blocks behind them live only on the person's
   * own devices and nodes, which all answer it "not found". Holding the vault root it can still mint a new peer id:
   * only a move to new words locks out a stolen device for good.
   */
  refuse: ((peer: string) => boolean) | undefined;

  constructor(
    private readonly node: Libp2p,
    private readonly local: Blockstore,
    options: BlockExchangeOptions = {},
  ) {
    // Per block, not per stream: 4000 per 10 s is 100 MB/s of 256 KiB blocks; the concurrency cap protects the disk.
    this.limiter = new PeerLimiter(options.maxRequestsPer10s ?? 4000, 10_000);
    // Many peers each under their own limit can still saturate the disk together; this caps the total.
    this.maxConcurrentServes = options.maxConcurrentServes ?? 64;
    this.protocols = options.protocols ?? [BLOCK_PROTOCOL_V11, BLOCK_PROTOCOL];
    this.onServed = options.onServed;
    this.refuse = options.refuse;
  }

  async start(): Promise<void> {
    if (this.protocols.includes(BLOCK_PROTOCOL)) {
      await this.node.handle(BLOCK_PROTOCOL, (stream, connection) => {
        void this.serveOne(stream, connection.remotePeer.toString());
      }, { maxInboundStreams: 256, runOnLimitedConnection: true });
    }
    if (this.protocols.includes(BLOCK_PROTOCOL_V11)) {
      await this.node.handle(BLOCK_PROTOCOL_V11, (stream, connection) => {
        void this.serveMany(stream, connection.remotePeer.toString());
      }, { maxInboundStreams: 64, runOnLimitedConnection: true });
    }
  }

  async stop(): Promise<void> {
    for (const p of this.protocols) await this.node.unhandle(p).catch(() => undefined);
  }

  /** One block as a response frame, or a status frame when it is missing or the peer is over its limit. */
  private async answer(cid: string, peer: string): Promise<Uint8Array> {
    if (!this.limiter.allow(peer) || this.inflight >= this.maxConcurrentServes) {
      this.stats.limited += 1;
      return Uint8Array.of(BlockStatus.RateLimited);
    }
    if (!isCID(cid)) return Uint8Array.of(BlockStatus.NotFound);
    let refused = false;
    try { refused = this.refuse?.(peer) ?? false; } catch { refused = true; }
    if (refused) {
      this.stats.refused = (this.stats.refused ?? 0) + 1;
      return Uint8Array.of(BlockStatus.NotFound);
    }
    this.inflight += 1;
    const block = await this.local.get(cid).catch(() => undefined).finally(() => { this.inflight -= 1; });
    if (block === undefined) return Uint8Array.of(BlockStatus.NotFound);
    const frame = new Uint8Array(block.length + 1);
    frame[0] = BlockStatus.Found;
    frame.set(block, 1);
    this.stats.served += 1;
    this.stats.servedBytes += block.length;
    try { this.onServed?.(peer, cid, block.length); } catch { /* a listener never breaks serving */ }
    return frame;
  }

  private async serveOne(stream: Stream, peer: string): Promise<void> {
    const lp = lpStream(stream, { maxDataLength: MAX_FRAME });
    try {
      const req = await lp.read({ signal: AbortSignal.timeout(10_000) });
      await lp.write(await this.answer(new TextDecoder().decode(req.subarray()), peer));
      await stream.close();
    } catch (err) {
      stream.abort(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private async serveMany(stream: Stream, peer: string): Promise<void> {
    const lp = lpStream(stream, { maxDataLength: Math.max(MAX_FRAME, MAX_WANT_FRAME) });
    try {
      const req = await lp.read({ signal: AbortSignal.timeout(10_000) });
      const cids = new TextDecoder().decode(req.subarray()).split('\n').filter(Boolean).slice(0, MAX_WANT);
      // Read a few blocks ahead of the one being written, so the disk and the link work at the same time.
      const ahead: Promise<Uint8Array>[] = [];
      let next = 0;
      const fill = (): void => { while (ahead.length < SERVE_AHEAD && next < cids.length) ahead.push(this.answer(cids[next++] as string, peer)); };
      fill();
      while (ahead.length > 0) {
        const frame = await (ahead.shift() as Promise<Uint8Array>);
        fill();
        await lp.write(frame, { signal: AbortSignal.timeout(30_000) });
      }
      await stream.close();
    } catch (err) {
      stream.abort(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /** Ask one peer for one block. Resolves undefined when the peer does not have it or misbehaves. */
  async fetchFrom(peer: PeerId, cid: string, timeoutMs = 10_000, options: FetchOptions = {}): Promise<Uint8Array | undefined> {
    return (await this.fetchManyFrom(peer, [cid], timeoutMs, options)).get(cid);
  }

  /**
   * Ask one peer for up to MAX_WANT blocks on one stream. The map holds the blocks that arrived and verified;
   * a CID that is missing from it was not found, was refused, or failed to verify. Peers without the want-list
   * protocol are asked one block per stream, in parallel. The CIDs go out in random order, so a peer cannot read a
   * file's layout from the order it is asked in; `options.onBlock` hears each block as it verifies, and
   * `options.signal` ends the request early (a copy arrived from another peer). Probe reads use this same path, so a
   * host cannot tell a check from a read.
   */
  async fetchManyFrom(peer: PeerId, cids: readonly string[], timeoutMs = 10_000, options: FetchOptions = {}): Promise<Map<string, Uint8Array>> {
    const out = new Map<string, Uint8Array>();
    if (cids.length === 0 || options.signal?.aborted) return out;
    const key = peer.toString();
    const order = shuffled(cids);
    if (!this.legacy.has(key)) {
      const got = await this.wantList(peer, order.slice(0, MAX_WANT), timeoutMs, options);
      if (got !== 'unsupported') {
        for (const [cid, block] of got) out.set(cid, block);
        if (order.length > MAX_WANT) for (const [cid, block] of await this.fetchManyFrom(peer, order.slice(MAX_WANT), timeoutMs, options)) out.set(cid, block);
        return out;
      }
      this.legacy.add(key);
    }
    await Promise.all(order.map(async (cid) => {
      const block = await this.fetchOne(peer, cid, timeoutMs, options);
      if (block) out.set(cid, block);
    }));
    return out;
  }

  /** Blocks from `peer` that failed verification since the last call (and resets the count): a peer that lies. */
  takeRejected(peer: PeerId): number {
    const key = peer.toString();
    const n = this.lied.get(key) ?? 0;
    this.lied.delete(key);
    return n;
  }

  private async verified(cid: string, res: Uint8Array, peer: string): Promise<Uint8Array | undefined> {
    if (res[0] !== BlockStatus.Found) return undefined;
    const block = res.slice(1);
    if (!(await verifyBlock(block, cid))) {
      this.stats.rejected += 1;
      this.lied.set(peer, (this.lied.get(peer) ?? 0) + 1);
      if (this.lied.size > 1024) this.lied.clear();
      return undefined;
    }
    this.stats.fetched += 1;
    this.stats.fetchedBytes += block.length;
    return block;
  }

  private async wantList(peer: PeerId, cids: readonly string[], timeoutMs: number, options: FetchOptions): Promise<Map<string, Uint8Array> | 'unsupported'> {
    const out = new Map<string, Uint8Array>();
    const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    let stream: Stream | undefined;
    try {
      stream = await openStream(this.node, peer, BLOCK_PROTOCOL_V11, { signal });
    } catch (err) {
      // An older peer: libp2p reports the protocol as unsupported during negotiation.
      if ((err as Error).name === 'UnsupportedProtocolError') return 'unsupported';
      if (!options.signal?.aborted) this.transportFailed.add(peer.toString());
      return out;
    }
    this.stats.requests += 1;
    this.stats.wanted += cids.length;
    try {
      const lp = lpStream(stream, {
        maxDataLength: Math.max(MAX_FRAME, MAX_WANT_FRAME),
        // The reader buffers whatever the muxer delivers, with no backpressure: a peer that sends faster than we
        // verify (a fast link, a busy event loop) overflowed the 4 MiB default mid-list. The whole answer fits here.
        maxBufferSize: cids.length * (MAX_FRAME + 8),
      });
      await lp.write(new TextEncoder().encode(cids.join('\n')), { signal });
      for (const cid of cids) {
        const res = (await lp.read({ signal })).subarray();
        const block = await this.verified(cid, res, peer.toString());
        if (!block) continue;
        out.set(cid, block);
        try { options.onBlock?.(cid, block); } catch { /* a listener never breaks the transfer */ }
      }
      await stream.close().catch(() => undefined);
    } catch {
      // The connection or stream broke mid-transfer (a relayed circuit can be torn down and rebuilt): what did not
      // arrive was not refused, so the caller may ask this peer again. A request the caller cancelled is neither.
      if (!options.signal?.aborted) this.transportFailed.add(peer.toString());
      stream.abort(new Error(options.signal?.aborted ? 'block fetch cancelled' : 'block fetch failed'));
    }
    return out;
  }

  /**
   * True once after a request to `peer` failed in transport (dial or stream broke), not because the peer said it
   * does not have the blocks. Reading clears it.
   */
  takeTransportFailure(peer: PeerId): boolean {
    return this.transportFailed.delete(peer.toString());
  }

  private async fetchOne(peer: PeerId, cid: string, timeoutMs: number, options: FetchOptions): Promise<Uint8Array | undefined> {
    const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    let stream: Stream | undefined;
    try {
      stream = await openStream(this.node, peer, BLOCK_PROTOCOL, { signal });
      this.stats.requests += 1;
      this.stats.wanted += 1;
      const lp = lpStream(stream, { maxDataLength: MAX_FRAME });
      await lp.write(new TextEncoder().encode(cid), { signal });
      const res = (await lp.read({ signal })).subarray();
      await stream.close().catch(() => undefined);
      const block = await this.verified(cid, res, peer.toString());
      if (block) try { options.onBlock?.(cid, block); } catch { /* a listener never breaks the transfer */ }
      return block;
    } catch {
      stream?.abort(new Error('block fetch failed'));
      return undefined;
    }
  }
}
