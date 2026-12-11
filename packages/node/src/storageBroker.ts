/**
 * The storage broker: network storage for people without a node of their own (docs/PINNING.md).
 * It runs on 127.0.0.1:<port>, for a relay's tunnel to expose as https://<relay>/storage/…:
 *
 *   POST /storage/put        X-Ghost-Request: base64url(signed storage_put); body = the listed blocks, back to back.
 *                            200 {added, usage} · 402 {reason: 'quota', …} · 400 bytes that do not match their CIDs
 *   POST /storage/drop       signed storage_drop                       → 200 {freedBytes, usage}
 *   POST /storage/usage      signed storage_usage                      → 200 usage, with how much is on Filecoin
 *   GET  /storage/block/<cid>                                          → the block (hot cache, else Filecoin)
 *   POST /storage/buy        {request: signed storage_buy}             → 402 with x402 payment requirements; with an
 *                            X-PAYMENT header the facilitator settles it, then 200 {txHash, usage} (StoragePayments)
 *   GET  /storage/stats                                                → counts only
 *   GET  /storage/token-key                                            → the token key {n, e, tokenBytes, id}
 *   POST /storage/issue      signed storage_issue (by the Ghost ID)    → 200 {sigs} blind signatures · 402 past its allowance
 *   POST /storage/redeem     signed storage_redeem (by the account)    → 200 {credited, usage} · 409 a token already spent
 *
 * Unlinkable credits (protocol storageTokens.ts): the Ghost ID only ever asks for blind-signed tokens; puts, drops,
 * usage and redemptions are signed by a storage account the broker cannot tie to any Ghost ID. Until
 * `legacyFreeUntil` a Ghost ID may still sign puts itself (older clients), with its free bytes less its tokens.
 *
 * Tiers: every kept block goes to Filecoin in two copies once packed into a segment (protocol segments.ts,
 * ColdStore). A hot block also stays in the hot cache on this machine's disk (fast reads, what agents read); a cold
 * block waits there only until it is packed. A block not in the hot cache is read back from Filecoin by its byte
 * range and checked against its CID; a hot one is cached again.
 *
 * Accounting is the protocol's StorageLedger, kept as an append-only log (ledger.jsonl); the Filecoin index is
 * segments.jsonl. Both are replayed on start. The broker sees storage accounts, CIDs and sizes of sealed, padded
 * ciphertext, and which Ghost IDs had how many tokens: never which account belongs to which Ghost ID, names, contents
 * or keys (still: the address and timing of requests; a client sends through the relay).
 */

import { constants, createPrivateKey, generateKeyPairSync, privateDecrypt, type KeyObject } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import {
  SegmentBuilder, StorageLedger, STORAGE_BATCH_MAX, STORAGE_BLOCK_MAX, STORAGE_REQUEST_TTL_MS, TOKEN_BYTES, b64uDecode, b64uEncode, isCID, putTier,
  quoteStorage, storageRequestProblem, tokenKeyId, tokenSpendId, verifyBlock, verifyToken,
  type LedgerEvent, type StorageBuy, type StorageDrop, type StorageIssue, type StoragePut, type StorageRedeem, type StorageUsage, type TokenKey,
} from '@ghostdrive/protocol';
import { FsBlockstore } from './fsBlockstore.js';
import { networkOf, requestIp } from './clientIp.js';
import { relayCors } from './cors.js';

/** Where Filecoin keeps a segment: one piece, one copy per provider. */
export interface ColdCopy { readonly providerId: string; readonly dataSetId: string; readonly pieceId: string; readonly url: string }

/** Filecoin as the broker uses it (filecoinCold.ts on Calibration or mainnet; tests keep it in memory). */
export interface ColdStore {
  put(segment: Uint8Array): Promise<{ pieceCid: string; copies: readonly ColdCopy[] }>;
  /** Bytes [start, end] (inclusive) of a piece, from one copy. */
  read(url: string, start: number, end: number): Promise<Uint8Array>;
}

/** x402 v1 payment requirements, scheme "exact" with an EIP-2612 permit. */
export interface PaymentRequirements {
  readonly scheme: 'exact';
  readonly network: string;
  readonly maxAmountRequired: string;
  readonly resource: string;
  readonly description: string;
  readonly mimeType: string;
  readonly payTo: string;
  readonly maxTimeoutSeconds: number;
  readonly asset: string;
  readonly extra: { readonly name: string; readonly version: string; readonly chainId: number; readonly transfer: 'eip2612-permit'; readonly facilitator: string };
}

/**
 * How space is paid for: test DRIVE over x402 into the storage pool (`payTo`), settled by a facilitator service,
 * which takes the 3.69% network fee to the fee wallet in the same settlement.
 */
export interface StoragePayments {
  readonly payTo: string;
  readonly facilitator: string;
  readonly asset: { readonly network: string; readonly chainId: number; readonly address: string; readonly name: string; readonly version: string };
  settle(paymentHeader: string, req: PaymentRequirements): Promise<{ success: boolean; txHash?: string; error?: string }>;
}

/** The facilitator over HTTP (a local service, e.g. http://127.0.0.1:4402). */
export function facilitatorSettle(url: string): StoragePayments['settle'] {
  return async (paymentHeader, paymentRequirements) => {
    const r = await fetch(`${url.replace(/\/+$/, '')}/settle`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paymentHeader, paymentRequirements }), signal: AbortSignal.timeout(90_000),
    });
    return (await r.json()) as { success: boolean; txHash?: string; error?: string };
  };
}

/** How long a segment may wait before it leaves for Filecoin, from GHOSTDRIVE_STORAGE_FLUSH_MINUTES
 * (default 6 hours, at least a minute: the broker checks once a minute). The value is decimal minutes —
 * Number() alone read `Infinity` as a segment that never leaves by age, `-5` as a one-minute flush of
 * whatever had arrived, `0x10` as 16 minutes and `0` as the default, none of them what was typed. */
export function storageFlushAfterMs(value: string | undefined): number {
  const v = (value ?? '').trim();
  if (!v) return 360 * 60_000;
  const minutes = /^\d+(\.\d+)?$/.test(v) ? Number(v) : Number.NaN;
  const ms = Math.max(1, minutes) * 60_000;
  if (!(minutes > 0) || !Number.isFinite(ms)) {
    throw new Error('GHOSTDRIVE_STORAGE_FLUSH_MINUTES must be a positive decimal number of minutes (e.g. 360)');
  }
  return ms;
}

export interface StorageBrokerOptions {
  readonly dir: string;
  readonly port: number;
  readonly cold: ColdStore;
  /** Free bytes per Ghost ID (protocol TESTNET_FREE_BYTES on the testnet). */
  readonly freeBytes: number;
  /** A segment is sent to Filecoin once this many bytes wait, or when the oldest has waited flushAfterMs. */
  readonly segmentBytes: number;
  readonly flushAfterMs: number;
  /** Bytes all Ghost IDs together may keep (default 100 GB): past it new puts wait. */
  readonly poolBytes?: number;
  /** Puts from one network a minute (default 120), counted before the request is read. */
  readonly putsPerAddressPerMinute?: number;
  /** New Ghost IDs one network may bring in a day (default 5). */
  readonly newOwnersPerAddressPerDay?: number;
  /** Buying space; without it /storage/buy answers 503. */
  readonly payments?: StoragePayments;
  /** Allowed browser origins; empty: the default origins (cors.ts). */
  readonly origins?: readonly string[];
  /** Until when (ms) a Ghost ID may sign puts itself with its free bytes (older clients); default: no end. */
  readonly legacyFreeUntil?: number;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

interface SegmentRecord {
  readonly id: string;
  readonly pieceCid: string;
  readonly copies: readonly ColdCopy[];
  readonly payloadBytes: number;
  readonly at: number;
  /** [cid, offset, length] */
  readonly entries: readonly (readonly [string, number, number])[];
}

const DAY = 86_400_000;
const MAX_JSON = 32 * 1024;

export class StorageBroker {
  private server: Server | null = null;
  private ledger: StorageLedger;
  private persisted = 0;
  private readonly hot: FsBlockstore;
  private readonly index = new Map<string, { segment: SegmentRecord; offset: number; length: number }>();
  private readonly segments: SegmentRecord[] = [];
  /** Kept blocks not on Filecoin yet, oldest first. */
  private readonly pending = new Map<string, { size: number; since: number }>();
  private flushing: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private readonly newOwners = new Map<string, number[]>();
  /** Signatures of drops already applied, until they expire: a replayed drop could delete blocks kept again since. */
  private readonly dropsSeen = new Map<string, number>();
  private readonly putTimes = new Map<string, number[]>();
  /** Signed buy requests already granted (their signatures), so one request buys once. */
  private readonly bought = new Set<string>();
  private buying: Promise<unknown> = Promise.resolve();
  private writes: Promise<void> = Promise.resolve();

  private tokenPrivate: KeyObject | null = null;
  private tokenPublic: TokenKey | null = null;

  constructor(private readonly o: StorageBrokerOptions) {
    this.ledger = new StorageLedger(this.ledgerOptions());
    this.hot = new FsBlockstore(join(o.dir, 'hot'));
  }

  private ledgerOptions() {
    return { freeBytes: this.o.freeBytes, ...(this.o.now ? { now: this.o.now } : {}), ...(this.o.legacyFreeUntil !== undefined ? { legacyFreeUntil: this.o.legacyFreeUntil } : {}) };
  }

  /** The token key: made once (RSA-2048), kept owner-only in token-key.pem; one key for everyone, so nobody is tagged. */
  private async loadTokenKey(): Promise<void> {
    const file = this.file('token-key.pem');
    let pem: string;
    try { pem = await readFile(file, 'utf8'); } catch {
      pem = generateKeyPairSync('rsa', { modulusLength: 2048, publicExponent: 65537 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
      await writeFile(file, pem, { mode: 0o600, flag: 'wx' }).catch(async () => { pem = await readFile(file, 'utf8'); });
    }
    this.tokenPrivate = createPrivateKey(pem);
    const jwk = this.tokenPrivate.export({ format: 'jwk' }) as { n: string; e: string };
    this.tokenPublic = { n: jwk.n, e: jwk.e, tokenBytes: TOKEN_BYTES };
  }

  /** What clients fetch, and pin by its id. */
  tokenKey(): TokenKey & { id: string } {
    if (!this.tokenPublic) throw new Error('the broker has not started');
    return { ...this.tokenPublic, id: tokenKeyId(this.tokenPublic) };
  }

  get port(): number { return (this.server?.address() as AddressInfo | null)?.port ?? this.o.port; }
  private now(): number { return this.o.now?.() ?? Date.now(); }
  private file(name: string): string { return join(this.o.dir, name); }

  async start(): Promise<void> {
    await mkdir(this.o.dir, { recursive: true, mode: 0o700 });
    const events = (await readLines(this.file('ledger.jsonl'))).map((l) => JSON.parse(l) as LedgerEvent);
    this.ledger = StorageLedger.replay(events, this.ledgerOptions());
    await this.loadTokenKey();
    for (const e of events) if (e.t === 'grant' && e.ref.startsWith('buy:')) this.bought.add(e.ref.split(':')[1]!);
    this.persisted = this.ledger.events().length;
    for (const line of await readLines(this.file('segments.jsonl'))) this.addSegment(JSON.parse(line) as SegmentRecord);
    const t = this.now();
    for (const b of this.ledger.kept()) if (!this.index.has(b.cid)) this.pending.set(b.cid, { size: b.size, since: t });
    this.server = createServer((req, res) => { void this.handle(req, res); });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.o.port, '127.0.0.1', () => resolve());
    });
    this.timer = setInterval(() => { void this.flushCold(false).catch((err: unknown) => this.o.log?.(`storage: Filecoin flush failed: ${short(err)}`)); }, 60_000);
    this.timer.unref();
    this.o.log?.(`storage: http://127.0.0.1:${this.port}/storage/stats (${this.segments.length} segments on Filecoin, ${this.pending.size} blocks waiting)`);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await new Promise<void>((r) => { if (this.server) this.server.close(() => r()); else r(); });
    await this.flushing;
    await this.writes;
  }

  private addSegment(s: SegmentRecord): void {
    this.segments.push(s);
    for (const [cid, offset, length] of s.entries) this.index.set(cid, { segment: s, offset, length });
  }

  /** Appends the ledger's new events to its log, in order. */
  private persist(): Promise<void> {
    const events = this.ledger.events().slice(this.persisted);
    this.persisted = this.ledger.events().length;
    if (!events.length) return this.writes;
    const text = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
    this.writes = this.writes.then(() => appendFile(this.file('ledger.jsonl'), text, { mode: 0o600 }));
    return this.writes;
  }

  usage(owner: string): StorageUsage & { coldBytes: number; coldCopies: number; pendingBytes: number } {
    let coldBytes = 0;
    let coldCopies = Infinity;
    let pendingBytes = 0;
    for (const [cid, size] of this.ledger.blocksOf(owner)) {
      const at = this.index.get(cid);
      if (at) { coldBytes += size; coldCopies = Math.min(coldCopies, at.segment.copies.length); } else pendingBytes += size;
    }
    return { ...this.ledger.usage(owner), coldBytes, coldCopies: coldCopies === Infinity ? 0 : coldCopies, pendingBytes };
  }

  /** Sends waiting blocks to Filecoin as segments: when enough wait, when the oldest waited long enough, or forced. */
  flushCold(force: boolean): Promise<void> {
    // a failed flush must not stay the chain's result: then every later flush returned that failure without trying
    const run = this.flushing.catch(() => undefined).then(() => this.flushOnce(force));
    this.flushing = run.catch(() => undefined);
    return run;
  }

  /** Failed Filecoin flushes in a row, and when the next try may start: 1, 2, 4… minutes, at most 30 (not every minute). */
  private coldFailures = 0;
  private coldRetryAt = 0;

  private async flushOnce(force: boolean): Promise<void> {
    if (this.pending.size === 0) return;
    if (!force && this.now() < this.coldRetryAt) return;
    let bytes = 0;
    let oldest = Infinity;
    for (const p of this.pending.values()) { bytes += p.size; oldest = Math.min(oldest, p.since); }
    if (!force && bytes < this.o.segmentBytes && this.now() - oldest < this.o.flushAfterMs) return;
    const queue = [...this.pending.keys()];
    while (queue.length) {
      const builder = new SegmentBuilder(this.o.segmentBytes);
      while (queue.length) {
        const cid = queue[0]!;
        const bytes = this.ledger.holders(cid) > 0 ? await this.hot.get(cid) : undefined;
        if (!bytes) { queue.shift(); this.pending.delete(cid); continue; }
        if (!builder.add(cid, bytes)) break;
        queue.shift();
      }
      if (builder.count === 0) break;
      const seg = await builder.build();
      let placed: Awaited<ReturnType<ColdStore['put']>>;
      try { placed = await this.o.cold.put(seg.bytes); } catch (err) {
        this.coldFailures++;
        this.coldRetryAt = this.now() + Math.min(30 * 60_000, 60_000 * 2 ** (this.coldFailures - 1));
        throw err;
      }
      this.coldFailures = 0; this.coldRetryAt = 0;
      const record: SegmentRecord = {
        id: `${this.now()}-${this.segments.length}`, pieceCid: placed.pieceCid, copies: placed.copies, payloadBytes: seg.payloadBytes, at: this.now(),
        entries: seg.entries.map((e) => [e.cid, e.offset, e.length] as const),
      };
      await appendFile(this.file('segments.jsonl'), JSON.stringify(record) + '\n', { mode: 0o600 });
      this.addSegment(record);
      for (const e of seg.entries) {
        this.pending.delete(e.cid);
        // cold blocks live on Filecoin only from here on
        if (!this.ledger.hotWanted(e.cid)) await this.hot.delete(e.cid);
      }
      this.o.log?.(`storage: segment ${record.id} on Filecoin as ${placed.pieceCid} (${seg.entries.length} blocks, ${placed.copies.length} copies)`);
    }
  }

  /** Drops a block from the hot cache only (it stays on Filecoin when it was packed). */
  async evictHot(cid: string): Promise<void> { await this.hot.delete(cid); }

  /** A block from the hot cache, else from any Filecoin copy by its byte range, checked and cached again. */
  async block(cid: string): Promise<Uint8Array | undefined> {
    const hot = await this.hot.get(cid);
    if (hot) return hot;
    const at = this.index.get(cid);
    if (!at) return undefined;
    for (const copy of at.segment.copies) {
      try {
        const bytes = await this.o.cold.read(copy.url, at.offset, at.offset + at.length - 1);
        if (bytes.length === at.length && (await verifyBlock(bytes, cid))) {
          if (this.ledger.hotWanted(cid)) await this.hot.put(cid, bytes);
          return bytes;
        }
      } catch (err) {
        this.o.log?.(`storage: Filecoin read from provider ${copy.providerId} failed: ${short(err)}`);
      }
    }
    return undefined;
  }

  private newOwnerAllowed(address: string): boolean {
    const since = this.now() - DAY;
    const net = networkOf(address);
    const seen = (this.newOwners.get(net) ?? []).filter((t) => t > since);
    if (seen.length >= (this.o.newOwnersPerAddressPerDay ?? 5)) return false;
    seen.push(this.now());
    this.newOwners.set(net, seen);
    return true;
  }

  /** One more put from `address`, unless it already sent its limit this minute. An IPv6 address counts by its /64. */
  private putAllowed(address: string): boolean {
    const key = networkOf(address);
    const since = this.now() - 60_000;
    const seen = (this.putTimes.get(key) ?? []).filter((t) => t > since);
    if (seen.length >= (this.o.putsPerAddressPerMinute ?? 120)) { this.putTimes.set(key, seen); return false; }
    seen.push(this.now());
    this.putTimes.set(key, seen);
    if (this.putTimes.size > 10_000) for (const [k, v] of this.putTimes) if (!v.some((t) => t > since)) this.putTimes.delete(k);
    return true;
  }

  private async put(req: IncomingMessage, address: string): Promise<{ code: number; body: unknown }> {
    if (!this.putAllowed(address)) return { code: 429, body: { error: 'too many uploads from this network; try again in a minute' } };
    let signed: StoragePut;
    try { signed = JSON.parse(Buffer.from(String(req.headers['x-ghost-request'] ?? ''), 'base64url').toString('utf8')) as StoragePut; } catch { return { code: 401, body: { error: 'sign the request with your Ghost ID' } }; }
    const problem = await storageRequestProblem(signed, 'storage_put', this.now());
    if (problem) return { code: 401, body: { error: problem } };
    const refs = signed.body.blocks;
    const total = refs.reduce((n, b) => n + b.size, 0);
    const body = await readBody(req, Math.min(total, STORAGE_BATCH_MAX * STORAGE_BLOCK_MAX));
    if (body.length !== total) return { code: 400, body: { error: `expected ${total} bytes of blocks, got ${body.length}` } };
    const blocks: { cid: string; bytes: Uint8Array }[] = [];
    let o = 0;
    for (const r of refs) {
      const bytes = body.subarray(o, o + r.size);
      o += r.size;
      if (!(await verifyBlock(bytes, r.cid))) return { code: 400, body: { error: `block ${r.cid} does not match its CID` } };
      blocks.push({ cid: r.cid, bytes });
    }
    const owner = signed.signer;
    const fresh = this.ledger.usage(owner).blocks === 0 && this.ledger.usage(owner).purchasedBytes === 0;
    if (fresh && !this.newOwnerAllowed(address)) return { code: 429, body: { error: 'too many new Ghost IDs from this network today' } };
    const newBytes = refs.filter((r) => this.ledger.holders(r.cid) === 0).reduce((n, r) => n + r.size, 0);
    if (this.ledger.totalBytes() + newBytes > (this.o.poolBytes ?? 100e9)) return { code: 507, body: { error: 'the testnet storage pool is full; try again later' } };
    const tier = putTier(signed);
    const admitted = this.ledger.admit(owner, refs, tier);
    if (!admitted.ok) return { code: 402, body: admitted };
    for (const b of blocks) {
      const packed = this.index.has(b.cid);
      if (packed && !this.ledger.hotWanted(b.cid)) continue;
      if (!packed && !admitted.added.some((a) => a.cid === b.cid) && (await this.hot.has(b.cid))) continue;
      await this.hot.put(b.cid, b.bytes);
      if (!this.index.has(b.cid) && !this.pending.has(b.cid)) this.pending.set(b.cid, { size: b.bytes.length, since: this.now() });
    }
    await this.persist();
    return { code: 200, body: { added: admitted.added.length, addedBytes: admitted.addedBytes, usage: this.usage(owner) } };
  }

  private async drop(req: IncomingMessage): Promise<{ code: number; body: unknown }> {
    const signed = (await readJson(req)) as StorageDrop;
    const problem = await storageRequestProblem(signed, 'storage_drop', this.now());
    if (problem) return { code: 401, body: { error: problem } };
    const t = this.now();
    for (const [sig, until] of this.dropsSeen) if (until < t) this.dropsSeen.delete(sig);
    if (this.dropsSeen.has(signed.sig)) return { code: 409, body: { error: 'this drop was already applied' } };
    this.dropsSeen.set(signed.sig, signed.body.at + 2 * STORAGE_REQUEST_TTL_MS);
    const freedBytes = this.ledger.drop(signed.signer, signed.body.cids);
    for (const cid of signed.body.cids) {
      if (this.ledger.holders(cid) > 0) continue;
      this.pending.delete(cid);
      await this.hot.delete(cid);
    }
    await this.persist();
    return { code: 200, body: { freedBytes, usage: this.usage(signed.signer) } };
  }

  private requirementFor(buy: StorageBuy): PaymentRequirements {
    const p = this.o.payments!;
    const q = quoteStorage(buy.body.tier, buy.body.bytes, buy.body.months);
    const gb = buy.body.bytes / 1e9;
    return {
      scheme: 'exact', network: p.asset.network, maxAmountRequired: q.grossUnits.toString(),
      // binds the payment to this one signed request
      resource: `ghostdrive:storage:buy:${buy.sig.slice(0, 32)}`,
      description: `${gb >= 1 ? `${gb} GB` : `${Math.round(gb * 1000)} MB`} of ${buy.body.tier} storage for ${buy.body.months} month${buy.body.months === 1 ? '' : 's'}`,
      mimeType: 'application/json', payTo: p.payTo, maxTimeoutSeconds: 300, asset: p.asset.address,
      extra: { name: p.asset.name, version: p.asset.version, chainId: p.asset.chainId, transfer: 'eip2612-permit', facilitator: p.facilitator },
    };
  }

  /** One buy at a time: a payment is settled and granted before the next one is looked at. */
  private buy(req: IncomingMessage): Promise<{ code: number; body: unknown }> {
    const run = this.buying.then(() => this.buyOnce(req));
    this.buying = run.catch(() => undefined);
    return run;
  }

  private async buyOnce(req: IncomingMessage): Promise<{ code: number; body: unknown }> {
    if (!this.o.payments) return { code: 503, body: { error: 'buying space is not open here yet' } };
    const body = (await readJson(req)) as { request?: StorageBuy } | null;
    const signed = body?.request;
    const problem = await storageRequestProblem(signed, 'storage_buy', this.now());
    if (problem || !signed) return { code: 401, body: { error: problem ?? 'sign the request with your Ghost ID' } };
    if (this.bought.has(signed.sig.slice(0, 32))) return { code: 409, body: { error: 'this purchase was already made' } };
    const requirement = this.requirementFor(signed);
    const header = String(req.headers['x-payment'] ?? '');
    if (!header) return { code: 402, body: { x402Version: 1, accepts: [requirement], error: 'payment required' } };
    let paid: { payload?: { payTo?: string; resource?: string; permit?: { value?: string } } };
    try { paid = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as typeof paid; } catch { return { code: 402, body: { x402Version: 1, accepts: [requirement], error: 'the payment header is not readable' } }; }
    // cheap checks before anything reaches the chain; the facilitator checks the signature and the permit itself
    if (paid.payload?.payTo?.toLowerCase() !== requirement.payTo.toLowerCase() || paid.payload.resource !== requirement.resource || paid.payload.permit?.value !== requirement.maxAmountRequired) {
      return { code: 402, body: { x402Version: 1, accepts: [requirement], error: 'the payment is not for this purchase' } };
    }
    let settled: { success: boolean; txHash?: string; error?: string };
    try { settled = await this.o.payments.settle(header, requirement); } catch (err) { return { code: 502, body: { error: `the payment could not be settled now: ${short(err)}` } }; }
    if (!settled.success || !settled.txHash) return { code: 402, body: { x402Version: 1, accepts: [requirement], error: settled.error ?? 'the payment was refused' } };
    const until = this.now() + signed.body.months * 30 * 86_400_000;
    this.ledger.grant(signed.signer, signed.body.bytes, `buy:${signed.sig.slice(0, 32)}:${settled.txHash}`, { tier: signed.body.tier, until });
    this.bought.add(signed.sig.slice(0, 32));
    await this.persist();
    this.o.log?.(`storage: ${requirement.description} bought (${settled.txHash})`);
    return { code: 200, body: { txHash: settled.txHash, until, usage: this.usage(signed.signer) } };
  }

  /** Blind-signs a Ghost ID's tokens and counts them against its allowance; the tokens it gets back are unlinkable. */
  private async issue(req: IncomingMessage, address: string): Promise<{ code: number; body: unknown }> {
    const signed = (await readJson(req)) as StorageIssue;
    const problem = await storageRequestProblem(signed, 'storage_issue', this.now());
    if (problem) return { code: 401, body: { error: problem } };
    const key = this.tokenKey();
    if (signed.body.key !== key.id) return { code: 409, body: { error: 'the token key changed; fetch it again', key } };
    const count = signed.body.blinded.length;
    if (count * TOKEN_BYTES > this.ledger.issuable(signed.signer)) {
      return { code: 402, body: { reason: 'quota', issuableBytes: this.ledger.issuable(signed.signer), needBytes: count * TOKEN_BYTES } };
    }
    const fresh = this.ledger.issuable(signed.signer) === this.o.freeBytes && this.ledger.usage(signed.signer).blocks === 0;
    if (fresh && !this.newOwnerAllowed(address)) return { code: 429, body: { error: 'too many new Ghost IDs from this network today' } };
    const k = Buffer.from(b64uDecode(key.n)).length - (b64uDecode(key.n)[0] === 0 ? 1 : 0);
    const sigs: string[] = [];
    for (const b of signed.body.blinded) {
      const m = b64uDecode(b);
      if (m.length !== k) return { code: 400, body: { error: 'a blinded token has the wrong length' } };
      sigs.push(b64uEncode(new Uint8Array(privateDecrypt({ key: this.tokenPrivate!, padding: constants.RSA_NO_PADDING }, m))));
    }
    this.ledger.issue(signed.signer, count);
    await this.persist();
    return { code: 200, body: { sigs, issuableBytes: this.ledger.issuable(signed.signer) } };
  }

  /** Credits a storage account with tokens: each verifies and was never spent; all or none. */
  private async redeem(req: IncomingMessage): Promise<{ code: number; body: unknown }> {
    const signed = (await readJson(req)) as StorageRedeem;
    const problem = await storageRequestProblem(signed, 'storage_redeem', this.now());
    if (problem) return { code: 401, body: { error: problem } };
    const key = this.tokenKey();
    const refs = new Set<string>();
    for (const t of signed.body.tokens) {
      if (!verifyToken(key, t)) return { code: 400, body: { error: 'a token does not verify' } };
      const ref = tokenSpendId(t);
      if (this.ledger.spent(ref) || refs.has(ref)) return { code: 409, body: { error: 'a token was already spent' } };
      refs.add(ref);
    }
    for (const ref of refs) this.ledger.grant(signed.signer, TOKEN_BYTES, ref);
    await this.persist();
    return { code: 200, body: { credited: refs.size * TOKEN_BYTES, usage: this.usage(signed.signer) } };
  }

  private cors(req: IncomingMessage, res: ServerResponse): boolean { return relayCors(req, res, this.o.origins, 'Content-Type, X-Ghost-Request, X-PAYMENT'); }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.cors(req, res)) { res.writeHead(403).end(); return; }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const url = new URL(req.url ?? '/', 'http://storage.local');
    const json = (code: number, body: unknown): void => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body)); };
    const address = requestIp(req);
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
      if (req.method === 'POST' && url.pathname === '/storage/put') { const r = await this.put(req, address); json(r.code, r.body); return; }
      if (req.method === 'POST' && url.pathname === '/storage/buy') { const r = await this.buy(req); json(r.code, r.body); return; }
      if (req.method === 'GET' && url.pathname === '/storage/token-key') { json(200, this.tokenKey()); return; }
      if (req.method === 'POST' && url.pathname === '/storage/issue') { const r = await this.issue(req, address); json(r.code, r.body); return; }
      if (req.method === 'POST' && url.pathname === '/storage/redeem') { const r = await this.redeem(req); json(r.code, r.body); return; }
      if (req.method === 'POST' && url.pathname === '/storage/drop') { const r = await this.drop(req); json(r.code, r.body); return; }
      if (req.method === 'POST' && url.pathname === '/storage/usage') {
        const signed = await readJson(req);
        const problem = await storageRequestProblem(signed, 'storage_usage', this.now());
        if (problem) { json(401, { error: problem }); return; }
        json(200, this.usage((signed as { signer: string }).signer));
        return;
      }
      const m = /^\/storage\/block\/([a-z2-7]+)$/.exec(url.pathname);
      if (req.method === 'GET' && m && isCID(m[1])) {
        const bytes = await this.block(m[1]!);
        if (!bytes) { res.writeHead(404).end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'public, max-age=31536000, immutable' }).end(bytes);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/storage/stats') {
        json(200, { segments: this.segments.length, waitingBlocks: this.pending.size, keptBytes: this.ledger.totalBytes() });
        return;
      }
      res.writeHead(404).end();
    } catch (err) {
      this.o.log?.(`storage: ${short(err)}`);
      if (!res.headersSent) json(400, { error: 'bad request' });
    }
  }
}

function short(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split('\n')[0]!.slice(0, 200);
}

async function readLines(file: string): Promise<string[]> {
  try { return (await readFile(file, 'utf8')).split('\n').filter(Boolean); } catch { return []; }
}

async function readBody(req: IncomingMessage, max: number): Promise<Uint8Array> {
  let size = 0;
  const parts: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new Error('too large');
    parts.push(chunk as Buffer);
  }
  return new Uint8Array(Buffer.concat(parts));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  try { return JSON.parse(Buffer.from(await readBody(req, MAX_JSON)).toString('utf8')) as unknown; } catch { return null; }
}
