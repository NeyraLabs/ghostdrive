/**
 * The node as the person's always-on mailbox: it receives envelopes for the owner's Ghost ID (stored as
 * ciphertext in <repo>/mail/inbox until a client collects them), and it sends on the owner's behalf from an outbox
 * (<repo>/mail/outbox) that keeps trying while the addressee is offline and holds scheduled messages until their time.
 * The node can open the owner's mail (it has the vault root) but the API only ever hands out envelopes.
 */
import { randomBytes } from 'node:crypto';
import { link, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Envelope } from '@ghostdrive/protocol';
import type { DeliveryResult, Messenger } from '@ghostdrive/swarm';

const SAFE = /^[a-z2-7]{20,40}$/;
/** Keep trying for a week, with backoff from 30 s to one hour. */
export const OUTBOX_TTL_MS = 7 * 24 * 3600_000;
const BACKOFF_MS = [30_000, 60_000, 300_000, 900_000, 3600_000];

export interface InboxItem { readonly envelope: Envelope; readonly receivedAt: number; readonly viaPeer?: string }

export interface OutboxItem {
  readonly envelope: Envelope;
  readonly createdAt: number;
  /** Earliest time to deliver (a scheduled message); createdAt for "now". */
  readonly at: number;
  readonly attempts: number;
  readonly nextTry: number;
  readonly lastError?: string;
  /** Sent by an agent on the person's behalf, not by the person: held while the hold switch (`holdWhile`) says so. */
  readonly byAgent?: true;
}

export type OutboxView = OutboxItem & { readonly id: string; readonly state: 'scheduled' | 'pending' };

async function readAll<T>(dir: string): Promise<Map<string, T>> {
  const out = new Map<string, T>();
  let names: string[] = [];
  try { names = await readdir(dir); } catch { return out; }
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try { out.set(n.slice(0, -5), JSON.parse(await readFile(join(dir, n), 'utf8')) as T); } catch { /* skip damaged */ }
  }
  return out;
}

/**
 * Writes beside the file, then renames over it. A plain writeFile truncates first: the node stopping between the
 * truncate and the write (the app quitting during a retry) left a 0-byte item that readAll skips forever, so the
 * message was lost without a word (2026-11-13). The temp name does not end in .json, so readAll never sees it.
 * `exclusive` keeps a file already there (link fails on EEXIST, answered false), as the inbox's `wx` used to,
 * without the empty file `wx` leaves when the write after the create never happens.
 */
async function writeAtomic(path: string, data: string, opts: { exclusive?: boolean } = {}): Promise<boolean> {
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, data);
    if (!opts.exclusive) { await rename(tmp, path); return true; }
    try { await link(tmp, path); return true; } catch (err) { if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false; throw err; }
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

/** Inbox limits: the whole inbox, one sender's waiting envelopes, and bytes on disk. */
export const INBOX_MAX_ITEMS = 10_000;
export const INBOX_MAX_PER_SENDER = 200;
export const INBOX_MAX_BYTES = 256 * 1024 * 1024;

export interface InboxLimits { readonly maxItems?: number; readonly maxPerSender?: number; readonly maxBytes?: number }

/**
 * Envelopes waiting for a client. A Ghost ID is free to make, so a count for the whole inbox alone let one stranger
 * fill it; there is also a per-sender share and a byte budget. A put over a limit answers 'full' (not a refusal), so
 * the sender keeps the message and tries again later.
 */
export class Inbox {
  private readonly maxItems: number;
  private readonly maxPerSender: number;
  private readonly maxBytes: number;
  /** id → (sender, bytes), built from disk on first use and kept in step by put/remove. */
  private index: Map<string, { from: string; bytes: number }> | undefined;
  private perSender = new Map<string, number>();
  private bytes = 0;
  /** Puts and removes one at a time: the limit checks are check-then-act over the counters above. */
  private queue: Promise<unknown> = Promise.resolve();

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  constructor(private readonly dir: string, limits: InboxLimits | number = {}) {
    const l = typeof limits === 'number' ? { maxItems: limits } : limits;
    this.maxItems = l.maxItems ?? INBOX_MAX_ITEMS;
    this.maxPerSender = l.maxPerSender ?? INBOX_MAX_PER_SENDER;
    this.maxBytes = l.maxBytes ?? INBOX_MAX_BYTES;
  }

  private async load(): Promise<Map<string, { from: string; bytes: number }>> {
    if (this.index) return this.index;
    const index = new Map<string, { from: string; bytes: number }>();
    let names: string[] = [];
    try { names = await readdir(this.dir); } catch { /* none yet */ }
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      try {
        const raw = await readFile(join(this.dir, n), 'utf8');
        const item = JSON.parse(raw) as InboxItem;
        index.set(n.slice(0, -5), { from: (item.envelope?.from ?? '').toLowerCase(), bytes: Buffer.byteLength(raw) });
      } catch { index.set(n.slice(0, -5), { from: '', bytes: 0 }); }
    }
    this.perSender = new Map();
    this.bytes = 0;
    for (const v of index.values()) { this.perSender.set(v.from, (this.perSender.get(v.from) ?? 0) + 1); this.bytes += v.bytes; }
    this.index = index;
    return index;
  }

  /** true when stored (or already there), 'full' when a limit is reached for now, false when not storable. */
  put(env: Envelope, viaPeer?: string): Promise<boolean | 'full'> {
    return this.serial(() => this.putLocked(env, viaPeer));
  }

  private async putLocked(env: Envelope, viaPeer?: string): Promise<boolean | 'full'> {
    if (!SAFE.test(env.id)) return false;
    await mkdir(this.dir, { recursive: true });
    const index = await this.load();
    if (index.has(env.id)) return true;
    const from = (env.from ?? '').toLowerCase();
    const item: InboxItem = { envelope: env, receivedAt: Date.now(), ...(viaPeer ? { viaPeer } : {}) };
    const raw = JSON.stringify(item);
    const bytes = Buffer.byteLength(raw);
    if (index.size >= this.maxItems || (this.perSender.get(from) ?? 0) >= this.maxPerSender || this.bytes + bytes > this.maxBytes) return 'full';
    const wrote = await writeAtomic(join(this.dir, `${env.id}.json`), raw, { exclusive: true });
    if (wrote) {
      index.set(env.id, { from, bytes });
      this.perSender.set(from, (this.perSender.get(from) ?? 0) + 1);
      this.bytes += bytes;
    }
    return true;
  }

  async list(): Promise<(InboxItem & { readonly id: string })[]> {
    return [...(await readAll<InboxItem>(this.dir))].map(([id, v]) => ({ ...v, id })).sort((a, b) => a.receivedAt - b.receivedAt);
  }

  remove(id: string): Promise<boolean> {
    return this.serial(() => this.removeLocked(id));
  }

  private async removeLocked(id: string): Promise<boolean> {
    if (!SAFE.test(id)) return false;
    try { await rm(join(this.dir, `${id}.json`)); } catch { return false; }
    const v = this.index?.get(id);
    if (v && this.index) {
      this.index.delete(id);
      const n = (this.perSender.get(v.from) ?? 1) - 1;
      if (n > 0) this.perSender.set(v.from, n); else this.perSender.delete(v.from);
      this.bytes -= v.bytes;
    }
    return true;
  }
}

export class Outbox {
  private timer: NodeJS.Timeout | undefined;
  private inflight: Promise<Record<string, DeliveryResult>> | null = null;

  constructor(private readonly dir: string, private readonly messenger: Messenger) {}

  /** Queues an envelope; `at` in the future makes it a scheduled message. Delivery is attempted at once when due. */
  async enqueue(env: Envelope, at = Date.now(), opts: { byAgent?: boolean } = {}): Promise<OutboxView> {
    if (!SAFE.test(env.id)) throw new Error('bad envelope id');
    await mkdir(this.dir, { recursive: true });
    const item: OutboxItem = { envelope: env, createdAt: Date.now(), at, attempts: 0, nextTry: at, ...(opts.byAgent ? { byAgent: true as const } : {}) };
    await writeAtomic(join(this.dir, `${env.id}.json`), JSON.stringify(item));
    if (at <= Date.now()) void this.tick();
    return { ...item, id: env.id, state: at > Date.now() ? 'scheduled' : 'pending' };
  }

  async list(): Promise<OutboxView[]> {
    const now = Date.now();
    return [...(await readAll<OutboxItem>(this.dir))].map(([id, v]) => ({ ...v, id, state: v.at > now ? 'scheduled' as const : 'pending' as const })).sort((a, b) => a.at - b.at);
  }

  async cancel(id: string): Promise<boolean> {
    if (!SAFE.test(id)) return false;
    try { await rm(join(this.dir, `${id}.json`)); return true; } catch { return false; }
  }

  /** Tries every due item once. Returns the delivery results by id; a concurrent call shares the running pass. */
  tick(): Promise<Record<string, DeliveryResult>> {
    if (this.inflight) return this.inflight;
    this.inflight = this.pass().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  private held: (() => Promise<boolean>) | null = null;

  /** A pause switch a product sets: nothing an agent queued goes out while this says so; it waits, its week still counting. The person's own messages still go. */
  holdWhile(fn: () => Promise<boolean>): void { this.held = fn; }

  private async pass(): Promise<Record<string, DeliveryResult>> {
    const results: Record<string, DeliveryResult> = {};
    const held = this.held ? await this.held().catch(() => true) : false;
    {
      const now = Date.now();
      for (const [id, item] of await readAll<OutboxItem>(this.dir)) {
        if (item.nextTry > now || (held && item.byAgent)) continue;
        if (now - item.createdAt > OUTBOX_TTL_MS) { await rm(join(this.dir, `${id}.json`)).catch(() => undefined); continue; }
        const r = await this.messenger.deliver(item.envelope);
        results[id] = r;
        if (r.ok || r.reason === 'refused') { await rm(join(this.dir, `${id}.json`)).catch(() => undefined); continue; }
        const attempts = item.attempts + 1;
        const wait = BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length) - 1] ?? 3600_000;
        const next: OutboxItem = { ...item, attempts, nextTry: Date.now() + wait, ...(r.detail ? { lastError: r.detail } : {}) };
        await writeAtomic(join(this.dir, `${id}.json`), JSON.stringify(next));
      }
    }
    return results;
  }

  start(everyMs = 30_000): void {
    void this.tick();
    this.timer = setInterval(() => { void this.tick(); }, everyMs);
    this.timer.unref();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); }
}
