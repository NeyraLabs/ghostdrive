/**
 * Device sync for local-first documents: /ghostdrive/docsync/1.0.0
 *
 * Devices of one user find each other through a secret DHT key that changes every UTC day (derived from the
 * user's key ring, so nobody else can compute it or link it across days), and, faster, through the rendezvous
 * table of any node they are connected to (rendezvous.ts: same key, sealed announcement, polled every few seconds).
 * Two devices then exchange sealed frames over a stream:
 *   → frame: sealSync({ v: 1, docs: DocHead[] })
 *   ← frame: the responder's sealed announcement, or an empty frame (and the stream closed) if ours did not open
 * A sibling keeps the stream open and sends the next frame on it, so an edit costs one trip instead of opening a
 * new stream each time (multistream-select takes a full round trip, half a second through a tunnelled relay).
 * A peer that closes after one exchange (an older build) is simply reopened next time.
 * A peer of another user cannot open the frame, learns nothing, and gets an empty reply. Document blocks are then
 * fetched through the normal block exchange; they are ciphertext and checked against their CIDs.
 *
 * One DocSync serves several key rings at once ("rings"): the person's own vault and every group they belong to
 * (shared vaults). Each ring has its own rendezvous keys, siblings and documents; a frame is opened with each
 * ring in turn, so a group member's device and the person's other device are told apart by which ring opens it.
 */

import type { Libp2p, PeerId, Stream } from '@libp2p/interface';
import { lpStream } from '@libp2p/utils';
import { openStream } from './streams.js';
import { CID } from 'multiformats/cid';
import { cidFromDigest, paddedWrites, type DocHead, type KeyRing } from '@ghostdrive/protocol';
import { peerIdFromString } from '@libp2p/peer-id';
import { decodeBlob, MAX_BLOB_BYTES, RendezvousClient } from './rendezvous.js';

export const DOC_SYNC_PROTOCOL = '/ghostdrive/docsync/1.0.0';
const MAX_FRAME = 256 * 1024;
/** A sibling's open sync stream is closed after this long without a frame (either side). */
const STREAM_IDLE_MS = 5 * 60_000;
/** An answer slower than this on a kept stream means the stream died quietly: the frame goes again on a new one. */
const KEPT_ANSWER_MS = 4_000;
/** Inline change blocks carried by one frame in all (each head carries at most INLINE_MAX_BYTES). */
const FRAME_INLINE_BUDGET = 96 * 1024;
const DAY_MS = 86_400_000;

export interface DocAnnouncement {
  readonly v: 1;
  readonly docs: readonly DocHead[];
  /**
   * The sender's own peer id, sealed in. A frame (or a presence blob a node hands out) is a replayable ciphertext;
   * naming its sender inside it lets the receiver tell the device that sealed it from a peer repeating it. Absent in
   * frames from older builds, which are still accepted.
   */
  readonly peer?: string;
  /** This device reads padded frames (protocol padding.ts): frames to it go out padded to a size bucket. */
  readonly pad?: 1;
}

/** One key ring synced by this device: whose documents, and how to merge what another device announces. */
export interface SyncRing {
  readonly keys: KeyRing;
  /** This device's current head records for this ring. */
  readonly localHeads: () => Promise<readonly DocHead[]>;
  /** Called with another device's head records; merge them (e.g. DocStore.importRemote with a swarm store). */
  readonly onRemote: (docs: readonly DocHead[], from: PeerId) => Promise<void>;
}

export interface DocSyncOptions extends SyncRing {
  /** How often to look for this user's other devices in the DHT. Default 60 s. */
  readonly discoverEveryMs?: number;
  /** How often to ask connected nodes' rendezvous tables (and refresh our entry). Default 5 s; 0 turns it off. */
  readonly presenceEveryMs?: number;
  /** Nodes asked per presence round. Default 3. */
  readonly presenceServers?: number;
  readonly now?: () => number;
  /**
   * Peers this device no longer syncs with (devices the person revoked, Ghost Mesh): they get the answer a stranger
   * gets, and what they announce is not merged. Checked on every frame, so a revoke takes effect at once.
   */
  readonly refuse?: (peer: PeerId) => boolean;
}

export interface DocSyncStats {
  sent: number;
  received: number;
  /** Frames from peers that are not this user's devices (they could not be opened). */
  foreign: number;
  /** Siblings first met through a node's rendezvous table. */
  presence: number;
  /** Frames sent padded to a size bucket (the other device said it reads padding). */
  padded: number;
}

function isAnnouncement(x: unknown): x is DocAnnouncement {
  const a = x as DocAnnouncement | null;
  return !!a && a.v === 1 && (a.peer === undefined || typeof a.peer === 'string') && Array.isArray(a.docs) && a.docs.length <= 64 && a.docs.every((d) =>
    typeof d?.docId === 'string' && Array.isArray(d.heads) && Array.isArray(d.changes)
    && (d.snapshot === undefined || typeof d.snapshot === 'string')
    && (d.inline === undefined || (typeof d.inline === 'object' && d.inline !== null && !Array.isArray(d.inline)
      && Object.keys(d.inline).length <= 16 && Object.values(d.inline).every((v) => typeof v === 'string'))));
}

interface Link {
  readonly stream: Stream;
  readonly lp: ReturnType<typeof lpStream>;
  /** Frames go out in order without waiting for answers; answers come back in the same order. */
  writes: Promise<unknown>;
  reads: Promise<unknown>;
  idle: ReturnType<typeof setTimeout> | undefined;
  /** It has answered a frame: from then on a missing answer means it died, not that it is still being opened. */
  answered: boolean;
}

export class DocSync {
  readonly stats: DocSyncStats = { sent: 0, received: 0, foreign: 0, presence: 0, padded: 0 };
  /** Peers that proved they hold any of this device's rings (union; see siblingsOf). */
  readonly siblings = new Set<string>();
  private readonly siblingsByRing = new Map<string, Set<string>>();
  private readonly rings = new Map<string, SyncRing>();
  private readonly primary: SyncRing;
  readonly rendezvous: RendezvousClient;
  private timer: ReturnType<typeof setInterval> | undefined;
  private presenceTimer: ReturnType<typeof setInterval> | undefined;
  private presenceBusy = false;
  private discoverBusy = false;
  /** Rings added while a discovery round was running: discovered once it finishes, not in parallel with it. */
  private readonly discoverPending = new Set<SyncRing>();
  private running = false;
  /** One announce per ring in flight; a change during it marks the ring dirty and one more round follows. */
  private readonly announcing = new Map<string, Promise<void>>();
  private readonly dirty = new Set<string>();
  /** One open sync stream per sibling peer, reused for every frame (pipelined, answers in order). */
  private readonly links = new Map<string, Link>();
  private readonly opening = new Map<string, Promise<Link>>();
  /** Devices whose announcements said they read padded frames. */
  private readonly padPeers = new Set<string>();

  constructor(private readonly node: Libp2p, private readonly opts: DocSyncOptions) {
    this.rendezvous = new RendezvousClient(node);
    this.primary = { keys: opts.keys, localHeads: opts.localHeads, onRemote: opts.onRemote };
    this.rings.set(opts.keys.keyId, this.primary);
  }

  /** Peers that proved they hold one ring's keys. */
  siblingsOf(keyId: string): ReadonlySet<string> { return this.siblingsByRing.get(keyId) ?? new Set(); }

  /** Starts syncing one more key ring (a group). Replaces a ring with the same key id. */
  addRing(ring: SyncRing): void {
    this.rings.set(ring.keys.keyId, ring);
    if (this.running) { void this.discover(ring); void this.presence(); }
  }

  removeRing(keyId: string): void {
    if (keyId === this.primary.keys.keyId) return;
    this.rings.delete(keyId);
    this.siblingsByRing.delete(keyId);
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await this.node.handle(DOC_SYNC_PROTOCOL, (stream, connection) => {
      void this.serve(stream, connection.remotePeer);
    }, { maxInboundStreams: 32, runOnLimitedConnection: true });
    void this.discover();
    this.timer = setInterval(() => { void this.discover(); }, this.opts.discoverEveryMs ?? 60_000);
    const every = this.opts.presenceEveryMs ?? 5_000;
    if (every > 0) {
      void this.presence();
      this.presenceTimer = setInterval(() => { void this.presence(); }, every);
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer !== undefined) clearInterval(this.timer);
    if (this.presenceTimer !== undefined) clearInterval(this.presenceTimer);
    for (const id of [...this.links.keys()]) this.dropLink(id);
    await this.node.unhandle(DOC_SYNC_PROTOCOL).catch(() => undefined);
  }

  /** DHT key for one UTC day, for one ring (the person's own by default). */
  async rendezvousCid(dayOffset = 0, ring: SyncRing = this.primary): Promise<string> {
    const day = Math.floor((this.opts.now?.() ?? Date.now()) / DAY_MS) + dayOffset;
    return cidFromDigest(await ring.keys.rendezvous(day));
  }

  /**
   * Our sealed heads for one ring. Direct frames carry the newest change blocks inline (capped per frame); the
   * presence blob a node keeps does not, so it stays small (rendezvous caps it) and holds no block bytes.
   */
  private async announcement(ring: SyncRing, opts: { inline?: boolean; pad?: boolean; max?: number } = {}): Promise<Uint8Array> {
    let budget = opts.inline === false ? 0 : FRAME_INLINE_BUDGET;
    const docs = (await ring.localHeads()).map((d) => {
      if (!d.inline) return d;
      const size = Object.values(d.inline).reduce((n, v) => n + v.length, 0);
      if (size > budget) { const { inline: _drop, ...rest } = d; return rest; }
      budget -= size;
      return d;
    });
    // `pad: 1` tells the other device it may pad what it sends here; we pad only to devices that said the same
    if (opts.pad === true) this.stats.padded += 1;
    return ring.keys.sealSync({ v: 1, docs, peer: this.node.peerId.toString(), pad: 1 } satisfies DocAnnouncement, { pad: opts.pad === true, max: opts.max ?? MAX_FRAME });
  }

  /** Opens a frame with each ring; undefined if it is from nobody we sync with. */
  private async open(frame: Uint8Array): Promise<{ ring: SyncRing; a: DocAnnouncement } | undefined> {
    if (frame.length === 0) return undefined;
    for (const ring of this.rings.values()) {
      try {
        const a = await ring.keys.openSync(frame);
        if (isAnnouncement(a)) return { ring, a };
      } catch { /* not this ring */ }
    }
    return undefined;
  }

  /**
   * Opening a frame proves the sealer holds the ring, not that `peer` is the sealer: anyone can repeat a sealed frame.
   * A frame that names its sender counts only from that peer; one from an older build (no name) is taken as before.
   */
  private from(theirs: { ring: SyncRing; a: DocAnnouncement } | undefined, peer: string): { ring: SyncRing; a: DocAnnouncement } | undefined {
    return theirs && (theirs.a.peer === undefined || theirs.a.peer === peer) ? theirs : undefined;
  }

  private refused(peer: PeerId): boolean {
    try { return this.opts.refuse?.(peer) ?? false; } catch { return true; }
  }

  private async accept(ring: SyncRing, a: DocAnnouncement, from: PeerId): Promise<void> {
    if (this.refused(from)) return;
    const id = from.toString();
    this.siblings.add(id);
    if (a.pad === 1) this.padPeers.add(id); else this.padPeers.delete(id);
    const set = this.siblingsByRing.get(ring.keys.keyId) ?? new Set<string>();
    set.add(id);
    this.siblingsByRing.set(ring.keys.keyId, set);
    this.stats.received += 1;
    await ring.onRemote(a.docs, from).catch(() => undefined);
  }

  private async serve(stream: Stream, from: PeerId): Promise<void> {
    const lp = lpStream(stream, { maxDataLength: MAX_FRAME });
    // Merges run in arrival order but never hold up reading the next frame or writing its answer.
    let merges: Promise<unknown> = Promise.resolve();
    try {
      // A sibling sends frame after frame on one stream; anything else gets one empty answer and the stream closes.
      for (;;) {
        let frame: Uint8Array;
        try {
          frame = (await lp.read({ signal: AbortSignal.timeout(STREAM_IDLE_MS) })).subarray();
        } catch {
          await stream.close().catch(() => undefined); // closed by the other side, or idle
          await merges;
          return;
        }
        const signal = AbortSignal.timeout(10_000);
        const theirs = this.refused(from) ? undefined : this.from(await this.open(frame), from.toString());
        if (!theirs) {
          this.stats.foreign += 1;
          await lp.write(new Uint8Array(0), { signal });
          await stream.close();
          return;
        }
        // Merge what they sent while our reply goes back: their edit shows here without waiting for the reply.
        const merging = merges.then(() => this.accept(theirs.ring, theirs.a, from));
        merges = merging.catch(() => undefined);
        await lp.write(await this.announcement(theirs.ring, { pad: theirs.a.pad === 1 }), { signal });
        this.stats.sent += 1;
      }
    } catch (err) {
      stream.abort(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private dropLink(id: string): void {
    const link = this.links.get(id);
    if (!link) return;
    this.links.delete(id);
    if (link.idle !== undefined) clearTimeout(link.idle);
    void link.stream.close().catch(() => link.stream.abort(new Error('doc sync link closed')));
  }

  /** The open sync stream to `peer`, opening one when there is none (or the old one is gone). */
  private async link(peer: PeerId, signal: AbortSignal): Promise<Link> {
    const id = peer.toString();
    const have = this.links.get(id);
    const s = have?.stream;
    if (have && s && s.status === 'open' && s.writeStatus === 'writable' && s.readStatus === 'readable' && s.remoteWriteStatus === 'writable') return have;
    if (have) this.dropLink(id);
    // Two announcements at once share one opening stream.
    let opening = this.opening.get(id);
    if (!opening) {
      opening = openStream(this.node, peer, DOC_SYNC_PROTOCOL, { signal }).then((stream) => {
        const link: Link = { stream, lp: lpStream(stream, { maxDataLength: MAX_FRAME }), writes: Promise.resolve(), reads: Promise.resolve(), idle: undefined, answered: false };
        this.links.set(id, link);
        return link;
      }).finally(() => this.opening.delete(id));
      this.opening.set(id, opening);
    }
    return opening;
  }

  /**
   * One frame out and its answer back on the peer's sync stream. Frames are pipelined: the next one is written
   * while earlier answers are still on the way, so an edit never waits a round trip behind the one before it.
   */
  private async roundTrip(peer: PeerId, frame: Uint8Array, signal: AbortSignal, sent?: () => void, answerMs?: number): Promise<Uint8Array> {
    const id = peer.toString();
    const link = await this.link(peer, signal);
    const written = link.writes.then(async () => { await link.lp.write(frame, { signal }); sent?.(); });
    link.writes = written.catch(() => undefined);
    const turn = link.reads.then(async () => {
      await written;
      // The deadline counts only the wait for this answer, and only on a stream that has answered before: opening
      // a stream and the answers queued ahead of ours can take seconds through a slow relay without anything wrong.
      const wait = answerMs !== undefined && link.answered ? AbortSignal.any([signal, AbortSignal.timeout(answerMs)]) : signal;
      return (await link.lp.read({ signal: wait })).subarray();
    });
    link.reads = turn.catch(() => undefined);
    try {
      const answer = await turn;
      link.answered = true;
      if (link.idle !== undefined) clearTimeout(link.idle);
      link.idle = setTimeout(() => this.dropLink(id), STREAM_IDLE_MS);
      return answer;
    } catch (err) {
      this.dropLink(id);
      throw err;
    }
  }

  /** Exchanges announcements with one peer for one ring. Resolves true if the peer holds that ring's keys. */
  async exchange(peer: PeerId, ring: SyncRing = this.primary, sent?: () => void): Promise<boolean> {
    if (this.refused(peer)) return false;
    const signal = AbortSignal.timeout(15_000);
    try {
      const frame = await this.announcement(ring, { pad: this.padPeers.has(peer.toString()) });
      let answer: Uint8Array;
      try {
        answer = await this.roundTrip(peer, frame, signal, sent, KEPT_ANSWER_MS);
      } catch {
        // The kept stream was gone (the other side restarted, an older build closed it after one frame, or the
        // circuit under it died without a word); roundTrip dropped it, so this goes on a new stream.
        answer = await this.roundTrip(peer, frame, signal, sent);
      }
      this.stats.sent += 1;
      const theirs = this.from(await this.open(answer), peer.toString());
      if (!theirs) {
        this.dropLink(peer.toString());
        this.siblingsByRing.get(ring.keys.keyId)?.delete(peer.toString());
        if (![...this.siblingsByRing.values()].some((s) => s.has(peer.toString()))) this.siblings.delete(peer.toString());
        return false;
      }
      await this.accept(theirs.ring, theirs.a, peer);
      return true;
    } catch {
      this.dropLink(peer.toString());
      return false;
    }
  }

  /** Sends our current heads to every known device of each ring (call after a local change); one ring with `keyId`. */
  async announce(keyId?: string): Promise<void> {
    const rings = keyId ? [this.rings.get(keyId)].filter((r): r is SyncRing => !!r) : [...this.rings.values()];
    await Promise.all(rings.map((ring) => this.announceRing(ring)));
    // The fresh heads also go into the nodes' tables, for a device that cannot be dialled right now. That round
    // talks to up to three nodes and must not hold up the direct push above, so it runs on its own.
    if ((this.opts.presenceEveryMs ?? 5_000) > 0) void this.presence();
  }

  /** Pushes one ring's heads to its known devices; calls during a push coalesce into one more push after it. */
  private announceRing(ring: SyncRing): Promise<void> {
    const id = ring.keys.keyId;
    const busy = this.announcing.get(id);
    if (busy) { this.dirty.add(id); return busy; }
    const run = (async () => {
      do {
        this.dirty.delete(id);
        const known = this.siblingsByRing.get(id) ?? new Set<string>();
        const peers = this.node.getPeers().filter((p) => known.has(p.toString()));
        // Wait until each frame is written, not for the answers: the next push goes out behind it on the same stream.
        await Promise.all(peers.map((p) => new Promise<void>((resolve) => {
          void this.exchange(p, ring, resolve).finally(resolve);
        })));
      } while (this.dirty.has(id) && this.running);
    })().finally(() => { this.announcing.delete(id); });
    this.announcing.set(id, run);
    return run;
  }

  /**
   * One presence round: register under today's key with every node that keeps a table (up to `presenceServers`),
   * and take in the other entries: a new device is dialled and synced; a known one has its heads merged from the
   * sealed blob, so a change reaches us even when no direct stream can be opened.
   */
  async presence(): Promise<number> {
    if (!this.running || this.presenceBusy) return 0;
    this.presenceBusy = true;
    let met = 0;
    try {
      const addrs = this.node.getMultiaddrs().map((m) => m.toString()).slice(0, 8);
      const servers = this.rendezvous.candidates().slice(0, this.opts.presenceServers ?? 3);
      for (const ring of [...this.rings.values()]) {
        const [today, yesterday] = await Promise.all([this.rendezvousCid(0, ring), this.rendezvousCid(-1, ring)]);
        // read by every device of the ring, old builds too: padded only once padded writes are switched on
        const blob = await this.announcement(ring, { inline: false, pad: paddedWrites.presence, max: MAX_BLOB_BYTES });
        const seen = new Set<string>();
        // Every node and both days at once: one round costs one trip instead of six in a row.
        const answers = await Promise.all(servers.flatMap((server) => [
          this.rendezvous.ask(server, today, { blob, addrs }),
          this.rendezvous.ask(server, yesterday, null),
        ]));
        {
          const entries = answers.flat();
          for (const e of entries) {
            if (seen.has(e.id) || !this.running) continue;
            seen.add(e.id);
            const theirs = this.from(await this.open(decodeBlob(e.blob)).catch(() => undefined), e.id);
            if (!theirs) { this.stats.foreign += 1; continue; }
            const peer = peerIdFromString(e.id);
            if (!this.siblingsByRing.get(theirs.ring.keys.keyId)?.has(e.id)) { this.stats.presence += 1; met += 1; }
            // Their heads from the blob first (blocks come through the swarm); then a direct exchange so they get ours.
            await this.accept(theirs.ring, theirs.a, peer);
            // A sibling we keep a stream to gets our edits on it already; only the others need an exchange.
            if (!this.links.has(e.id)) void this.exchange(peer, theirs.ring);
          }
        }
      }
    } catch { /* a node that stopped answering is tried again next round */ } finally {
      this.presenceBusy = false;
    }
    return met;
  }

  /** Announces this device under today's secret keys and syncs with every other device found there (all rings, or one). */
  async discover(only?: SyncRing): Promise<number> {
    if (!this.running) return 0;
    // One round at a time, as with presence: a round walks the DHT and then exchanges with each provider in turn
    // (15 s apiece), so it routinely outlasts the discovery interval, and rounds started on top of each other
    // repeated the same DHT walks and exchanges without bound. A full round asked for while one runs is left to
    // the next interval; one ring (addRing) is queued and runs as soon as the current round finishes.
    if (this.discoverBusy) {
      if (only) this.discoverPending.add(only);
      return 0;
    }
    this.discoverBusy = true;
    try {
      let synced = 0;
      let rings: readonly SyncRing[] | undefined = only ? [only] : undefined;
      for (;;) {
        for (const ring of rings ?? [...this.rings.values()]) synced += await this.discoverRing(ring);
        const pending = [...this.discoverPending].filter((ring) => [...this.rings.values()].includes(ring));
        this.discoverPending.clear();
        if (!this.running || pending.length === 0) return synced;
        rings = pending;
      }
    } finally {
      this.discoverBusy = false;
      this.discoverPending.clear();
    }
  }

  private async discoverRing(ring: SyncRing): Promise<number> {
    const today = CID.parse(await this.rendezvousCid(0, ring));
    void this.node.contentRouting.provide(today, { signal: AbortSignal.timeout(30_000) }).catch(() => undefined);
    const found = new Map<string, PeerId>();
    // Yesterday too, so two devices on either side of midnight UTC still meet.
    for (const key of [today, CID.parse(await this.rendezvousCid(-1, ring))]) {
      try {
        for await (const prov of this.node.contentRouting.findProviders(key, { signal: AbortSignal.timeout(15_000) })) {
          if (prov.id.equals(this.node.peerId)) continue;
          if (prov.multiaddrs.length > 0) await this.node.peerStore.merge(prov.id, { multiaddrs: prov.multiaddrs }).catch(() => undefined);
          found.set(prov.id.toString(), prov.id);
        }
      } catch { /* DHT lookups time out routinely on small networks */ }
    }
    let synced = 0;
    for (const peer of found.values()) if (await this.exchange(peer, ring)) synced += 1;
    return synced;
  }
}
