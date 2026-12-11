/**
 * The relay's public pulse (protocol pulse.ts), served on 127.0.0.1:<pulsePort> for the tunnel to expose as
 * https://<relay>/pulse/…:
 *   GET  /pulse/stats  { online, nodes, joined: { total, today, byMethod }, at }
 *   POST /pulse/join   { ticket, method, nonce }  → 204 (counted or already known)
 * Online: distinct peers with a connection open now or within the last two minutes. Nodes: those among them that
 * serve the network's DHT. Peer ids stay in memory and are never published. Joined: distinct anonymous tickets, kept
 * in <repo>/pulse/joins.json with only their method and UTC day. Tickets are limited per client address.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Libp2p } from '@libp2p/interface';
import { PULSE_METHODS, PULSE_WORK_BITS, verifyPulseJoin, type PulseMethod, type PulseStats } from '@ghostdrive/protocol';
import { networkOf, requestIp } from './clientIp.js';
import { relayCors } from './cors.js';

export const ONLINE_WINDOW_MS = 2 * 60_000;
const MAX_BODY = 1024;
const PER_ADDRESS_PER_HOUR = 12;
const MAX_TICKETS = 2_000_000;

/**
 * joins.json: the members from before joins.log, read only. `hours`: new members per UTC hour ('YYYY-MM-DDTHH'), the last
 * 48; `last`: when the latest joined (ms). Since then each new member is one line of joins.log, `<ticket> <method> <ms>`:
 * a join appends a line instead of rewriting every member.
 */
interface Saved { v: 1; tickets: Record<string, [PulseMethod, string]>; hours?: Record<string, number>; last?: number }
const LOG_EVERY_MS = 1000;

/** No new member for this long: the relay says so in its log, once per quiet spell. */
export const QUIET_WARN_MS = 3 * 3_600_000;
const hourOf = (ms: number): string => new Date(ms).toISOString().slice(0, 13);

export interface PulseOptions {
  readonly libp2p: Libp2p;
  readonly dir: string;
  readonly port: number;
  /** The DHT protocol a node serves; browsers do not. */
  readonly nodeProtocol: string;
  readonly origins?: readonly string[];
  readonly log?: (line: string) => void;
  readonly now?: () => number;
  /** Tests only: lower work and limits. */
  readonly workBits?: number;
  readonly perAddressPerHour?: number;
}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export class Pulse {
  private server: Server | null = null;
  private readonly seen = new Map<string, number>();
  private readonly tickets = new Map<string, true>();
  private readonly byMethod = new Map<string, number>();
  private readonly byDay = new Map<string, number>();
  private readonly perAddress = new Map<string, number[]>();
  private saving: Promise<void> = Promise.resolve();
  private pendingLines: string[] = [];
  private logTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly now: () => number;
  private hours: Record<string, number> = {};
  private last: number | null = null;
  private warnedFor: number | null = null;
  private quietTimer: ReturnType<typeof setInterval> | null = null;
  private loaded = false;
  private listening = false;
  private starting: Promise<void> | null = null;

  constructor(private readonly o: PulseOptions) {
    this.now = o.now ?? Date.now;
  }

  /** Starting twice, or again after a stop, must not recount the saved members or leak a server and timer. */
  async start(): Promise<void> {
    if (this.server) return;
    this.starting ??= this.doStart().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async doStart(): Promise<void> {
    await mkdir(this.o.dir, { recursive: true, mode: 0o700 });
    if (!this.loaded) {
      this.loaded = true;
      try {
        const saved = JSON.parse(await readFile(join(this.o.dir, 'joins.json'), 'utf8')) as Saved;
        if (saved.v === 1 && saved.tickets && typeof saved.tickets === 'object') for (const [k, [m, d]] of Object.entries(saved.tickets)) if (!this.tickets.has(k)) this.count(k, m, d);
        if (saved.hours && typeof saved.hours === 'object') this.hours = saved.hours;
        if (typeof saved.last === 'number') this.last = saved.last;
      } catch { /* first start */ }
      try {
        for (const line of (await readFile(join(this.o.dir, 'joins.log'), 'utf8')).split('\n')) {
          const [ticket, method, at] = line.split(' ');
          const ms = Number(at);
          if (!ticket || !method || !Number.isFinite(ms) || this.tickets.has(ticket)) continue;
          this.count(ticket, method, day(ms));
          this.hour(ms);
        }
      } catch { /* no member since */ }
    }
    if (!this.listening) {
      this.listening = true;
      this.o.libp2p.addEventListener('connection:close', (e) => { this.seen.set(e.detail.remotePeer.toString(), this.now()); });
    }
    const server = createServer((req, res) => { void this.handle(req, res); });
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.o.port, '127.0.0.1', () => resolve());
      });
    } catch (err) {
      if (this.server === server) this.server = null;
      throw err;
    }
    this.o.log?.(`pulse: http://127.0.0.1:${this.o.port}/pulse/stats (${this.tickets.size} members known)`);
    if (!this.quietTimer) {
      this.quietTimer = setInterval(() => this.checkQuiet(), 15 * 60_000);
      this.quietTimer.unref?.();
    }
  }

  /** Logs once per quiet spell when nobody new has joined for QUIET_WARN_MS (the relay's journal shows when). */
  checkQuiet(): void {
    if (this.last === null || this.warnedFor === this.last || this.now() - this.last < QUIET_WARN_MS) return;
    this.warnedFor = this.last;
    this.o.log?.(`pulse: no new member for ${Math.floor((this.now() - this.last) / 3_600_000)} h (last ${new Date(this.last).toISOString()}): check sign-up`);
  }

  async stop(): Promise<void> {
    if (this.quietTimer) { clearInterval(this.quietTimer); this.quietTimer = null; }
    const server = this.server;
    this.server = null;
    await new Promise<void>((r) => { if (server) server.close(() => r()); else r(); });
    this.flushLog();
    await this.saving;
  }

  /** Online devices and nodes now; joined members from the tickets. */
  async stats(): Promise<PulseStats> {
    const t = this.now();
    const self = this.o.libp2p.peerId.toString();
    const ids = new Set<string>();
    for (const c of this.o.libp2p.getConnections()) ids.add(c.remotePeer.toString());
    for (const [id, at] of this.seen) {
      if (t - at <= ONLINE_WINDOW_MS) ids.add(id); else this.seen.delete(id);
    }
    ids.delete(self);
    let nodes = 0;
    for (const id of ids) {
      const conn = this.o.libp2p.getConnections().find((c) => c.remotePeer.toString() === id);
      if (!conn) continue;
      try {
        const peer = await this.o.libp2p.peerStore.get(conn.remotePeer);
        if (peer.protocols.includes(this.o.nodeProtocol)) nodes++;
      } catch { /* not identified yet */ }
    }
    const byMethod = Object.fromEntries(PULSE_METHODS.map((m) => [m, this.byMethod.get(m) ?? 0])) as Record<PulseMethod, number>;
    const byHour = Array.from({ length: 24 }, (_, i) => this.hours[hourOf(t - (23 - i) * 3_600_000)] ?? 0);
    return { online: ids.size, nodes, joined: { total: this.tickets.size, today: this.byDay.get(day(t)) ?? 0, byMethod }, at: t, recent: { lastJoinAt: this.last, byHour } };
  }

  private count(ticket: string, method: string, d: string): void {
    this.tickets.set(ticket, true);
    this.byMethod.set(method, (this.byMethod.get(method) ?? 0) + 1);
    this.byDay.set(d, (this.byDay.get(d) ?? 0) + 1);
  }

  private hour(ms: number): void {
    const h = hourOf(ms);
    this.hours[h] = (this.hours[h] ?? 0) + 1;
    if (this.last === null || ms > this.last) this.last = ms;
  }

  /** Counts a ticket once. Returns false when it is not valid work or the address is over its limit. */
  join(body: unknown, address: string): 'counted' | 'known' | 'invalid' | 'limited' {
    if (!verifyPulseJoin(body, this.o.workBits ?? PULSE_WORK_BITS)) return 'invalid';
    if (this.tickets.has(body.ticket)) return 'known';
    const t = this.now();
    const net = networkOf(address);
    const recent = (this.perAddress.get(net) ?? []).filter((x) => t - x < 3_600_000);
    if (recent.length >= (this.o.perAddressPerHour ?? PER_ADDRESS_PER_HOUR) || this.tickets.size >= MAX_TICKETS) return 'limited';
    recent.push(t);
    this.perAddress.set(net, recent);
    this.count(body.ticket, body.method, day(t));
    this.hour(t);
    if (Object.keys(this.hours).length > 72) for (const k of Object.keys(this.hours).sort().slice(0, -48)) delete this.hours[k];
    this.pendingLines.push(`${body.ticket} ${body.method} ${t}\n`);
    this.logTimer ??= setTimeout(() => this.flushLog(), LOG_EVERY_MS);
    this.logTimer.unref?.();
    return 'counted';
  }

  /** Appends the members that joined since the last flush, in one write. */
  private flushLog(): void {
    if (this.logTimer) { clearTimeout(this.logTimer); this.logTimer = null; }
    if (!this.pendingLines.length) return;
    const text = this.pendingLines.join('');
    this.pendingLines = [];
    this.saving = this.saving.then(() => appendFile(join(this.o.dir, 'joins.log'), text, { mode: 0o600 }))
      .catch((err: unknown) => { this.o.log?.(`pulse: could not save (${err instanceof Error ? err.message : String(err)})`); });
  }

  private cors(req: IncomingMessage, res: ServerResponse): boolean { return relayCors(req, res, this.o.origins); }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.cors(req, res)) { res.writeHead(403).end(); return; }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const path = (req.url ?? '').split('?')[0];
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
      if (req.method === 'GET' && path === '/pulse/stats') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=10' }).end(JSON.stringify(await this.stats()));
        return;
      }
      if (req.method === 'POST' && path === '/pulse/join') {
        const body = await readBody(req);
        // The tunnel puts the client's address here; on loopback without it, everyone shares one budget.
        const address = requestIp(req);
        const r = this.join(body, address);
        res.writeHead(r === 'invalid' ? 400 : r === 'limited' ? 429 : 204).end();
        return;
      }
      res.writeHead(404).end();
    } catch {
      res.writeHead(400).end();
    }
  }
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const parts: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error('too large');
    parts.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
}
