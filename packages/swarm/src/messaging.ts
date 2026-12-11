/**
 * Messages and identity lookups over the swarm.
 *
 *   /ghostdrive/identity/1.0.0  → request (empty frame) ← the peer's signed identity record
 *   /ghostdrive/message/1.0.0   → one envelope          ← { ok: true } or { ok: false, error }
 *
 * Whoever can receive for a Ghost ID (the person's node, their open devices) provides the id's rendezvous CID
 * in the DHT. A sender finds those providers, fetches the identity record from one of them if it still needs
 * the mailbox key, then hands the sealed envelope to any of them. Envelopes are ciphertext signed by the sender;
 * the receiver verifies the signature and that it is the addressee before storing anything.
 *
 * Anyone can provide that CID, so a provider's word is worth nothing by itself. The receiver answers with a receipt
 * signed by the addressee's Ghost ID key over the envelope (verdict 'ok' or 'refused'); the sender counts a delivery
 * or a final refusal only when that signature verifies. Any other answer is "unreachable": the sender keeps the
 * message and tries the next provider, later again.
 */
import type { Libp2p, PeerId, Stream } from '@libp2p/interface';
import { lpStream } from '@libp2p/utils';
import { peerIdFromString } from '@libp2p/peer-id';
import { openStream } from './streams.js';
import { CID } from 'multiformats/cid';
import { base32Decode, base32Encode, identityCid, publicKeyOf, verifyEnvelope, verifyIdentityRecord, verifySignature, type Envelope, type IdentityRecord } from '@ghostdrive/protocol';

export const IDENTITY_PROTOCOL = '/ghostdrive/identity/1.0.0';
export const MESSAGE_PROTOCOL = '/ghostdrive/message/1.0.0';
const MAX_FRAME = 160 * 1024;
const RECEIPT_DOMAIN = 'ghostdrive/message-receipt/v1';
export type ReceiptVerdict = 'ok' | 'refused';
type Receipted = Pick<Envelope, 'id' | 'to' | 'from' | 'sig'>;
const receiptBytes = (verdict: ReceiptVerdict, e: Receipted): Uint8Array => te.encode(`${RECEIPT_DOMAIN}|${verdict}|${e.id}|${e.to.toLowerCase()}|${e.from}|${e.sig}`);

/** The addressee's signature that it took (or refused) exactly this envelope; base32. */
export async function signDeliveryReceipt(sign: (message: Uint8Array) => Promise<Uint8Array>, verdict: ReceiptVerdict, env: Receipted): Promise<string> {
  return base32Encode(await sign(receiptBytes(verdict, env)));
}

/** True when `receipt` is `env.to`'s own signature for this verdict on this envelope. */
export async function verifyDeliveryReceipt(verdict: ReceiptVerdict, env: Receipted, receipt: unknown): Promise<boolean> {
  if (typeof receipt !== 'string' || receipt.length > 200) return false;
  try { return await verifySignature(publicKeyOf(env.to.toLowerCase()), receiptBytes(verdict, env), base32Decode(receipt)); } catch { return false; }
}
const te = new TextEncoder();
const td = new TextDecoder();

export interface MessengerOptions {
  readonly ghostId: string;
  /** The current signed record for this Ghost ID (alias and reach hints may change). */
  readonly identityRecord: () => Promise<IdentityRecord>;
  /** A verified envelope addressed to us arrived. Return true to take it, 'full' when the inbox is at a limit (the sender retries), false to refuse it (blocked sender). */
  readonly onMessage: (envelope: Envelope, from: PeerId) => Promise<boolean | 'full'>;
  /**
   * Signs with the Ghost ID key, so the sender can tell this receiver from a peer that only claims to receive for the
   * id. Without it the receiver still stores mail, but senders that check receipts keep the message queued.
   */
  readonly sign?: (message: Uint8Array) => Promise<Uint8Array>;
  /** How often to re-provide the rendezvous (DHT records expire). Default 10 minutes. */
  readonly announceEveryMs?: number;
}

/**
 * `refused`: this receiver will not take the envelope (wrong addressee, bad signature, blocked): final.
 * `full`: the receiver's inbox is at its limit for now: try another device of the addressee, and later again.
 */
export type DeliveryResult = { readonly ok: true; readonly peer: string } | { readonly ok: false; readonly reason: 'unreachable' | 'refused' | 'full'; readonly detail?: string };

export class Messenger {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;
  /** Start and stop run one at a time, in call order (see start). */
  private lifecycle: Promise<void> = Promise.resolve();
  readonly stats = { received: 0, refused: 0, full: 0, served: 0, delivered: 0 };

  constructor(private readonly node: Libp2p, private readonly opts: MessengerOptions) {}

  start(): Promise<void> {
    // Serialised with stop(): a stop that lands while start() is still registering handlers used to
    // unhandle nothing (the second handler was not registered yet), after which start() registered it
    // and set the announce timer on a stopped messenger, and a later stop() returned early because
    // `running` was already false, leaving both running for good.
    const run = this.lifecycle.then(() => this.startNow());
    this.lifecycle = run.catch(() => undefined);
    return run;
  }

  private async startNow(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await this.node.handle(IDENTITY_PROTOCOL, (stream) => { void this.serveIdentity(stream); }, { maxInboundStreams: 32, runOnLimitedConnection: true });
    await this.node.handle(MESSAGE_PROTOCOL, (stream, connection) => { void this.receive(stream, connection.remotePeer); }, { maxInboundStreams: 32, runOnLimitedConnection: true });
    void this.announce();
    this.timer = setInterval(() => { void this.announce(); }, this.opts.announceEveryMs ?? 10 * 60_000);
    if (typeof this.timer === 'object' && 'unref' in this.timer) (this.timer as { unref(): void }).unref();
  }

  stop(): Promise<void> {
    const run = this.lifecycle.then(() => this.stopNow());
    this.lifecycle = run.catch(() => undefined);
    return run;
  }

  private async stopNow(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    await this.node.unhandle(IDENTITY_PROTOCOL).catch(() => undefined);
    await this.node.unhandle(MESSAGE_PROTOCOL).catch(() => undefined);
  }

  /** Tells the DHT that this peer receives for our Ghost ID. */
  async announce(): Promise<void> {
    if (!this.running) return;
    const cid = CID.parse(await identityCid(this.opts.ghostId));
    await this.node.contentRouting.provide(cid, { signal: AbortSignal.timeout(30_000) }).catch(() => undefined);
  }

  private async serveIdentity(stream: Stream): Promise<void> {
    const lp = lpStream(stream, { maxDataLength: MAX_FRAME });
    try {
      const signal = AbortSignal.timeout(10_000);
      await lp.read({ signal }); // the request frame carries nothing
      await lp.write(te.encode(JSON.stringify(await this.opts.identityRecord())), { signal });
      this.stats.served += 1;
      await stream.close();
    } catch (err) {
      stream.abort(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private async receive(stream: Stream, from: PeerId): Promise<void> {
    const lp = lpStream(stream, { maxDataLength: MAX_FRAME });
    const reply = async (body: { ok: boolean; error?: string; receipt?: string }, signal: AbortSignal): Promise<void> => { await lp.write(te.encode(JSON.stringify(body)), { signal }); };
    try {
      const signal = AbortSignal.timeout(15_000);
      const env = JSON.parse(td.decode((await lp.read({ signal })).subarray())) as Envelope;
      if (env.to?.toLowerCase() !== this.opts.ghostId.toLowerCase()) { this.stats.refused += 1; await reply({ ok: false, error: 'not for this peer' }, signal); await stream.close(); return; }
      if (!(await verifyEnvelope(env))) { this.stats.refused += 1; await reply({ ok: false, error: 'bad signature' }, signal); await stream.close(); return; }
      const accepted = await this.opts.onMessage(env, from).catch(() => false);
      // A full inbox is not a verdict on the sender: say so, or the sender's outbox drops the message for good.
      if (accepted === true) this.stats.received += 1; else if (accepted === 'full') this.stats.full += 1; else this.stats.refused += 1;
      // a verdict is signed so the sender can trust it; 'full' is not a verdict and stays unsigned
      const sign = this.opts.sign;
      const receipt = sign && accepted !== 'full' ? await signDeliveryReceipt(sign, accepted === true ? 'ok' : 'refused', env) : undefined;
      await reply(accepted === true ? { ok: true, ...(receipt ? { receipt } : {}) } : { ok: false, error: accepted === 'full' ? 'full' : 'refused', ...(receipt ? { receipt } : {}) }, signal);
      await stream.close();
    } catch (err) {
      stream.abort(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /** Peers currently providing a Ghost ID's rendezvous, nearest first as the DHT returns them. */
  async providers(ghostId: string, limit = 8): Promise<PeerId[]> {
    const cid = CID.parse(await identityCid(ghostId));
    const out = new Map<string, PeerId>();
    try {
      for await (const prov of this.node.contentRouting.findProviders(cid, { signal: AbortSignal.timeout(15_000) })) {
        if (prov.id.equals(this.node.peerId)) continue;
        if (prov.multiaddrs.length > 0) await this.node.peerStore.merge(prov.id, { multiaddrs: prov.multiaddrs }).catch(() => undefined);
        out.set(prov.id.toString(), prov.id);
        if (out.size >= limit) break;
      }
    } catch { /* lookups time out on small networks */ }
    return [...out.values()];
  }

  /** Asks one peer who it receives for. Null when it does not answer or the record does not verify. */
  async identityFrom(peerOrId: PeerId | string): Promise<IdentityRecord | null> {
    const peer = typeof peerOrId === 'string' ? peerIdFromString(peerOrId) : peerOrId;
    const signal = AbortSignal.timeout(10_000);
    let stream: Stream | undefined;
    try {
      stream = await openStream(this.node, peer, IDENTITY_PROTOCOL, { signal });
      const lp = lpStream(stream, { maxDataLength: MAX_FRAME });
      await lp.write(new Uint8Array(0), { signal });
      const rec = JSON.parse(td.decode((await lp.read({ signal })).subarray())) as IdentityRecord;
      await stream.close().catch(() => undefined);
      return (await verifyIdentityRecord(rec)) ? rec : null;
    } catch {
      stream?.abort(new Error('identity lookup failed'));
      return null;
    }
  }

  /** Who is this Ghost ID: its current signed record from any peer that receives for it. */
  async lookup(ghostId: string): Promise<IdentityRecord | null> {
    for (const peer of await this.providers(ghostId)) {
      const rec = await this.identityFrom(peer);
      if (rec && rec.ghostId.toLowerCase() === ghostId.toLowerCase()) return rec;
    }
    return null;
  }

  /** Hands the envelope to one peer. */
  async deliverTo(peerOrId: PeerId | string, env: Envelope): Promise<DeliveryResult> {
    const peer = typeof peerOrId === 'string' ? peerIdFromString(peerOrId) : peerOrId;
    const signal = AbortSignal.timeout(15_000);
    let stream: Stream | undefined;
    try {
      stream = await openStream(this.node, peer, MESSAGE_PROTOCOL, { signal });
      const lp = lpStream(stream, { maxDataLength: MAX_FRAME });
      await lp.write(te.encode(JSON.stringify(env)), { signal });
      const ack = JSON.parse(td.decode((await lp.read({ signal })).subarray())) as { ok: boolean; error?: string; receipt?: unknown };
      await stream.close().catch(() => undefined);
      // The peer was found through a public DHT record anyone can add: believe it only when the addressee signed.
      if (ack.ok) {
        if (await verifyDeliveryReceipt('ok', env, ack.receipt)) { this.stats.delivered += 1; return { ok: true, peer: peer.toString() }; }
        return { ok: false, reason: 'unreachable', detail: 'this peer did not prove it receives for the addressee (no signed receipt)' };
      }
      if (ack.error === 'full') return { ok: false, reason: 'full', detail: "the recipient's inbox is full for now" };
      if (await verifyDeliveryReceipt('refused', env, ack.receipt)) return { ok: false, reason: 'refused', ...(ack.error ? { detail: ack.error } : {}) };
      return { ok: false, reason: 'unreachable', detail: 'this peer refused without proving it receives for the addressee' };
    } catch (err) {
      stream?.abort(new Error('delivery failed'));
      return { ok: false, reason: 'unreachable', detail: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Finds who receives for the addressee and hands the envelope to the first that takes it. */
  async deliver(env: Envelope): Promise<DeliveryResult> {
    let last: DeliveryResult = { ok: false, reason: 'unreachable', detail: 'nobody is receiving for this Ghost ID right now' };
    for (const peer of await this.providers(env.to)) {
      last = await this.deliverTo(peer, env);
      if (last.ok || last.reason === 'refused') return last;
    }
    return last;
  }
}
