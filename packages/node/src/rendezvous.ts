/**
 * The node side of /ghostdrive/rendezvous/1.0.0 (see @ghostdrive/swarm rendezvous.ts): an in-memory table of opaque
 * key → { peer, addresses, sealed blob, expiry }. Bounded in every direction (keys, entries per key, keys per peer,
 * blob size per namespace, and one byte budget for the whole table), entries expire after RENDEZVOUS_TTL_MS, and a
 * peer only ever replaces its own entry. A full table makes room by evicting what was refreshed longest ago once it
 * has been idle a minute, and a reply never grows past one frame, however many entries a key holds.
 *
 * A key policy (extensions.ts `registerKeyPolicy`) is the one place the node looks inside a blob: a namespace of keys
 * with its own blob limit and a content check. A policy may name the owner of a blob, and one owner then holds one slot
 * per key however many peers it registers from. So a flood of fake registrations cannot fill the table that real
 * participants need. The core has no policy of its own; a product built on the node registers its namespaces.
 */
import type { Libp2p, PeerId, Stream } from '@libp2p/interface';
import { lpStream } from '@libp2p/utils';
import { keyPolicyFor } from './extensions.js';
import {
  isRendezvousRequest, MAX_ADDRS, MAX_PEERS_PER_KEY, MAX_RENDEZVOUS_FRAME, RENDEZVOUS_PROTOCOL, RENDEZVOUS_TTL_MS,
  type RendezvousEntry, type RendezvousReply,
} from '@ghostdrive/swarm';

const MAX_KEYS = 20_000;
const MAX_KEYS_PER_PEER = 8;
/**
 * Everything the table holds, in characters of key, peer id, blob and addresses plus a fixed overhead per entry.
 * Peer ids cost nothing and a relay behind cloudflared sees every client as 127.0.0.1, so per-peer limits alone let
 * throwaway identities grow the table until the heap gave out; this caps the whole table instead.
 */
export const RENDEZVOUS_BUDGET_BYTES = 64 * 1024 * 1024;
const ENTRY_OVERHEAD = 256;
/**
 * Largest blob (base64url characters) of a key no policy claims (a policy sets its own limit). Such a key is a device
 * presence entry from docSync.ts: a sealed list of head records for the vault's 24 documents with up to 31 change CIDs
 * each between compactions, which measures 30 to 40 thousand characters on a busy vault, so 48 000 (the swarm limit of
 * 64 KiB never fitted in a reply frame anyway).
 */
export const MAX_PLAIN_BLOB_CHARS = 48_000;
/** A reply frame stays inside the client's MAX_RENDEZVOUS_FRAME, with room for the JSON around the entries. */
export const MAX_REPLY_CHARS = MAX_RENDEZVOUS_FRAME - 1024;
/**
 * A full table makes room by dropping the entry refreshed longest ago, but only when that entry has been idle this
 * long: honest clients refresh every 5 to 30 s, so a flood can never push them out; it can only fill what is idle.
 */
export const MIN_IDLE_TO_EVICT_MS = 60_000;
/** Entries dropped at most per registration to make room (each frees bytes; a new key may need several). */
const MAX_EVICTIONS_PER_REGISTER = 256;
const te = new TextEncoder();
const td = new TextDecoder();

interface Stored extends RendezvousEntry { readonly expires: number; readonly at: number; readonly size: number; readonly owner?: string; readonly ownerAt?: number }

export interface RendezvousOptions {
  /** Tests: the table's byte budget, key count and the idle time before an entry may be evicted. */
  readonly budgetBytes?: number;
  readonly maxKeys?: number;
  readonly minIdleToEvictMs?: number;
}

const slot = (key: string, peer: string): string => `${key} ${peer}`;
const sizeOf = (key: string, peer: string, blob: string, addrs: readonly string[]): number =>
  ENTRY_OVERHEAD + key.length + peer.length + blob.length + addrs.reduce((n, a) => n + a.length, 0);

export class RendezvousServer {
  private readonly keys = new Map<string, Map<string, Stored>>();
  private readonly perPeer = new Map<string, Set<string>>();
  /** Every entry in the order it was last refreshed, oldest first (a Map keeps insertion order). */
  private readonly lru = new Map<string, { readonly key: string; readonly peer: string }>();
  private used = 0;
  readonly stats = { requests: 0, registered: 0, refused: 0, evicted: 0, trimmedReplies: 0,
    /** Registrations a key policy refused after reading the blob, by policy name. */
    policyRefused: {} as Record<string, number> };
  private timer: ReturnType<typeof setInterval> | undefined;
  private started = false;

  constructor(private readonly node: Libp2p, private readonly ttlMs = RENDEZVOUS_TTL_MS, private readonly opts: RendezvousOptions = {}) {}

  async start(): Promise<void> {
    // Starting again would register the protocol twice and overwrite the sweep timer, leaking the first
    // interval past stop(); a start after a stop still works.
    if (this.started) return;
    this.started = true;
    try {
      await this.node.handle(RENDEZVOUS_PROTOCOL, (stream, connection) => { void this.serve(stream, connection.remotePeer); }, { maxInboundStreams: 64, runOnLimitedConnection: true });
    } catch (err) {
      this.started = false;
      throw err;
    }
    this.timer = setInterval(() => this.sweep(), 60_000);
    if (typeof this.timer === 'object' && 'unref' in this.timer) (this.timer as { unref(): void }).unref();
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    await this.node.unhandle(RENDEZVOUS_PROTOCOL).catch(() => undefined);
  }

  get keyCount(): number { return this.keys.size; }
  /** What the table holds now, in the units of RENDEZVOUS_BUDGET_BYTES. */
  get bytesUsed(): number { return this.used; }

  private get budget(): number { return this.opts.budgetBytes ?? RENDEZVOUS_BUDGET_BYTES; }
  private get maxKeys(): number { return this.opts.maxKeys ?? MAX_KEYS; }

  /** Drops expired entries and empty keys. */
  sweep(now = Date.now()): void {
    for (const [key, entries] of this.keys) {
      for (const [id, e] of entries) if (e.expires <= now) this.drop(key, id);
    }
  }

  private drop(key: string, peer: string): void {
    const entries = this.keys.get(key);
    const e = entries?.get(peer);
    if (!entries || !e) return;
    entries.delete(peer);
    if (entries.size === 0) this.keys.delete(key);
    this.used -= e.size;
    this.lru.delete(slot(key, peer));
    const mine = this.perPeer.get(peer);
    mine?.delete(key);
    if (mine && mine.size === 0) this.perPeer.delete(peer);
  }

  /** Drops the entry refreshed longest ago when it is expired or idle long enough; false when none may go. */
  private evictOldest(now: number): boolean {
    const first = this.lru.values().next();
    if (first.done) return false;
    const { key, peer } = first.value;
    const e = this.keys.get(key)?.get(peer);
    if (e && e.expires > now && now - e.at < (this.opts.minIdleToEvictMs ?? MIN_IDLE_TO_EVICT_MS)) return false;
    this.drop(key, peer);
    this.stats.evicted += 1;
    return true;
  }

  /** The largest blob a key takes: the limit of the policy that claims it, else that of a presence entry. */
  static maxBlobChars(key: string): number {
    return keyPolicyFor(key)?.maxBlobChars ?? MAX_PLAIN_BLOB_CHARS;
  }

  /**
   * Stores (or refreshes) `peer`'s entry under `key`. Refused when the blob is too large for the key's namespace,
   * the peer already holds MAX_KEYS_PER_PEER other keys, or the table is full of entries that are all still in use.
   */
  register(key: string, peer: string, blob: string, addrs: readonly string[], now: number, owner?: string, ownerAt?: number): boolean {
    if (blob.length > RendezvousServer.maxBlobChars(key)) return false;
    const mine = this.perPeer.get(peer);
    if (!mine?.has(key) && (mine?.size ?? 0) >= MAX_KEYS_PER_PEER) return false;
    // one slot per Ghost ID: a newer registration from another peer of the same owner takes the old one's place.
    // A signed record is public (any lookup returns it), so a replay from another peer is not "newer": it only wins
    // when the owner signed it later than the entry it would replace, which only the owner can do.
    const existing = this.keys.get(key);
    if (owner && existing) {
      for (const [id, e] of existing) {
        if (id !== peer && e.owner === owner && e.expires > now && ownerAt !== undefined && e.ownerAt !== undefined && ownerAt <= e.ownerAt) return false;
      }
      for (const [id, e] of existing) if (id !== peer && e.owner === owner) this.drop(key, id);
    }
    const kept = addrs.slice(0, MAX_ADDRS);
    const size = sizeOf(key, peer, blob, kept);
    // our own previous entry is replaced, so its bytes do not count against the room we need
    const previous = this.keys.get(key)?.get(peer);
    if (previous) this.drop(key, peer);
    const evictIdle = (): boolean => this.evictOldest(now);
    let evictions = 0;
    while (this.used + size > this.budget) {
      if (evictions++ >= MAX_EVICTIONS_PER_REGISTER || !evictIdle()) return this.restore(key, peer, previous);
    }
    if (!this.keys.has(key)) {
      while (this.keys.size >= this.maxKeys) {
        if (evictions++ >= MAX_EVICTIONS_PER_REGISTER || !evictIdle()) return this.restore(key, peer, previous);
      }
    }
    const entries = this.keys.get(key);
    if (entries && entries.size >= MAX_PEERS_PER_KEY) {
      // a full key gives up its stalest entry when that one is idle; otherwise the newcomer waits
      let stalest: Stored | undefined;
      for (const e of entries.values()) if (!stalest || e.at < stalest.at) stalest = e;
      const idle = stalest && (stalest.expires <= now || now - stalest.at >= (this.opts.minIdleToEvictMs ?? MIN_IDLE_TO_EVICT_MS));
      if (!stalest || !idle) return this.restore(key, peer, previous);
      this.drop(key, stalest.id);
      this.stats.evicted += 1;
    }
    this.put(key, { id: peer, addrs: kept, blob, expires: now + this.ttlMs, at: now, size, ...(owner ? { owner } : {}), ...(ownerAt !== undefined ? { ownerAt } : {}) });
    return true;
  }

  /** Puts a refused refresh's old entry back (it was taken out to measure the room). Always false. */
  private restore(key: string, peer: string, previous: Stored | undefined): false {
    if (previous && this.used + previous.size <= this.budget && (this.keys.has(key) || this.keys.size < this.maxKeys)) this.put(key, previous);
    const entries = this.keys.get(key);
    if (entries && entries.size === 0) this.keys.delete(key);
    return false;
  }

  private put(key: string, e: Stored): void {
    let entries = this.keys.get(key);
    if (!entries) { entries = new Map(); this.keys.set(key, entries); }
    entries.set(e.id, e);
    this.used += e.size;
    this.lru.set(slot(key, e.id), { key, peer: e.id });
    const mine = this.perPeer.get(e.id) ?? new Set<string>();
    mine.add(key);
    this.perPeer.set(e.id, mine);
  }

  /**
   * The others under `key` for `me`, in random order and only as many as fit one reply frame: 32 entries of up to
   * 48 000 characters made a 1.5 MB reply from a 100-byte query, and a frame over MAX_RENDEZVOUS_FRAME was refused
   * by every client anyway. Shuffled, so a client polling a crowded key meets all of them over a few rounds.
   */
  lookup(key: string, me: string, now: number): RendezvousEntry[] {
    const entries = this.keys.get(key);
    if (!entries) return [];
    const live = [...entries.values()].filter((e) => e.id !== me && e.expires > now);
    for (let i = live.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [live[i], live[j]] = [live[j]!, live[i]!];
    }
    const out: RendezvousEntry[] = [];
    let chars = 0;
    for (const e of live) {
      const cost = e.blob.length + e.id.length + e.addrs.reduce((n, a) => n + a.length + 3, 0) + 32;
      if (chars + cost > MAX_REPLY_CHARS) continue;
      chars += cost;
      out.push({ id: e.id, addrs: e.addrs, blob: e.blob });
    }
    if (out.length < live.length) this.stats.trimmedReplies += 1;
    return out;
  }

  private async serve(stream: Stream, from: PeerId): Promise<void> {
    const lp = lpStream(stream, { maxDataLength: MAX_RENDEZVOUS_FRAME });
    try {
      const signal = AbortSignal.timeout(10_000);
      const req: unknown = JSON.parse(td.decode((await lp.read({ signal })).subarray()));
      this.stats.requests += 1;
      const reply = (peers: RendezvousEntry[]): Promise<void> => lp.write(te.encode(JSON.stringify({ v: 1, peers } satisfies RendezvousReply)), { signal });
      if (!isRendezvousRequest(req)) { this.stats.refused += 1; await reply([]); await stream.close(); return; }
      const now = Date.now();
      const me = from.toString();
      if (req.register) {
        let owner: string | undefined;
        let ownerAt: number | undefined;
        let admitted = req.register.blob.length <= RendezvousServer.maxBlobChars(req.key);
        const policy = admitted ? keyPolicyFor(req.key) : undefined;
        if (admitted && policy) {
          const verdict = await policy.check(req.key, req.register.blob, now);
          if (verdict.ok) { owner = verdict.owner; ownerAt = verdict.at; }
          else { admitted = false; this.stats.policyRefused[policy.name] = (this.stats.policyRefused[policy.name] ?? 0) + 1; }
        }
        if (!admitted || !this.register(req.key, me, req.register.blob, req.register.addrs, now, owner, ownerAt)) this.stats.refused += 1;
        else this.stats.registered += 1;
      }
      await reply(req.want ? this.lookup(req.key, me, now) : []);
      await stream.close();
    } catch (err) {
      stream.abort(err instanceof Error ? err : new Error(String(err)));
    }
  }
}
