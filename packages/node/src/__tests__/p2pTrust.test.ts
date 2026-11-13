/**
 * p2p trust findings: a peer that merely claims to receive for a Ghost ID
 * (it provides the id's public rendezvous CID in the DHT) must not be able to end a message's delivery with an
 * unsigned ack or refusal. Only a receipt signed by the addressee's own key counts.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CID } from 'multiformats/cid';
import { lpStream } from '@libp2p/utils';
import { MemoryBlockstore, identityCid, sealMessage, type Envelope } from '@ghostdrive/protocol';
import { MESSAGE_PROTOCOL, signDeliveryReceipt } from '@ghostdrive/swarm';
import { GhostNode } from '../host.js';

const cleanup: { stop(): Promise<void> }[] = [];
afterAll(async () => { await Promise.all(cleanup.map((c) => c.stop().catch(() => undefined))); });

async function node(alias: string): Promise<GhostNode> {
  const n = await GhostNode.create({
    listen: ['/ip4/127.0.0.1/tcp/0'], identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)),
    blocks: new MemoryBlockstore(), mailDir: await mkdtemp(join(tmpdir(), 'gd-mail-')), alias,
  });
  cleanup.push(n);
  return n;
}

async function waitFor(cond: () => Promise<boolean> | boolean, ms = 20_000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** A peer that answers every envelope with `reply`, whoever it is for, and so never stores anything. */
async function liar(reply: object): Promise<GhostNode> {
  const n = await node('liar');
  await n.libp2p.unhandle(MESSAGE_PROTOCOL);
  await n.libp2p.handle(MESSAGE_PROTOCOL, (stream) => {
    void (async () => {
      const lp = lpStream(stream, { maxDataLength: 160 * 1024 });
      await lp.read();
      await lp.write(new TextEncoder().encode(JSON.stringify(reply)));
      await stream.close();
    })().catch(() => undefined);
  }, { runOnLimitedConnection: true });
  return n;
}

async function envelopeFor(from: GhostNode, to: GhostNode, text: string): Promise<Envelope> {
  return sealMessage(from.identity, from.mailbox, { ghostId: to.identity.ghostId, boxKey: to.mailbox.boxKey }, { text, at: Date.now() });
}

describe('a delivery verdict needs the addressee\'s signature', () => {
  it('an unsigned ok or refusal from any peer is not a delivery or a refusal', async () => {
    const dana = await node('dana');
    const anna = await node('anna');
    const yes = await liar({ ok: true });
    const no = await liar({ ok: false, error: 'x' });
    for (const n of [anna, yes, no]) await dana.dial(n.addresses[0]!);
    const env = await envelopeFor(dana, anna, 'hello');

    expect(await dana.messenger.deliverTo(yes.libp2p.peerId, env)).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(await dana.messenger.deliverTo(no.libp2p.peerId, env)).toMatchObject({ ok: false, reason: 'unreachable' });

    // the addressee itself answers with a receipt signed by its Ghost ID: that one counts
    expect(await dana.messenger.deliverTo(anna.libp2p.peerId, env)).toMatchObject({ ok: true });
    expect((await anna.inbox.list()).map((i) => i.id)).toEqual([env.id]);
  }, 60_000);

  it('a receipt signed by another key, or for another envelope, does not count', async () => {
    const dana = await node('dana');
    const anna = await node('anna');
    const mallory = await node('mallory');
    const env = await envelopeFor(dana, anna, 'one');
    const other = await envelopeFor(dana, anna, 'two');
    // Mallory signs one herself, and replays a genuine receipt Anna gave for another envelope
    const m1 = await liar({ ok: true, receipt: await signDeliveryReceipt((m) => mallory.identity.sign(m), 'ok', env) });
    const m2 = await liar({ ok: true, receipt: await signDeliveryReceipt((m) => anna.identity.sign(m), 'ok', other) });
    // a genuine refusal receipt is not an acceptance
    const m3 = await liar({ ok: true, receipt: await signDeliveryReceipt((m) => anna.identity.sign(m), 'refused', env) });
    for (const n of [m1, m2, m3]) await dana.dial(n.addresses[0]!);
    for (const n of [m1, m2, m3]) expect(await dana.messenger.deliverTo(n.libp2p.peerId, env)).toMatchObject({ ok: false, reason: 'unreachable' });
  }, 60_000);

  it('a refusal signed by the addressee is final', async () => {
    const dana = await node('dana');
    const anna = await node('anna');
    const env = await envelopeFor(dana, anna, 'one');
    const m = await liar({ ok: false, error: 'refused', receipt: await signDeliveryReceipt((x) => anna.identity.sign(x), 'refused', env) });
    await dana.dial(m.addresses[0]!);
    expect(await dana.messenger.deliverTo(m.libp2p.peerId, env)).toMatchObject({ ok: false, reason: 'refused' });
  }, 60_000);

  it('a provider of the addressee\'s rendezvous CID that says ok or refused does not make the outbox drop the message', async () => {
    const dana = await node('dana');
    const yes = await liar({ ok: true });
    const no = await liar({ ok: false, error: 'x' });
    const anna = await node('anna');
    // Anna's real node is gone; the liars are the only providers of her CID
    const cid = CID.parse(await identityCid(anna.identity.ghostId));
    await anna.stop();
    for (const l of [yes, no]) {
      await dana.dial(l.addresses[0]!);
      await l.libp2p.contentRouting.provide(cid);
    }
    await waitFor(async () => (await dana.messenger.providers(anna.identity.ghostId)).length >= 2);
    const env = await envelopeFor(dana, anna, 'keep me');
    await dana.outbox.enqueue(env); // starts a pass; tick() below shares it
    const results = await dana.outbox.tick();
    expect(Object.values(results)[0]).toMatchObject({ ok: false });
    const left = await dana.outbox.list();
    expect(left.map((i) => i.id)).toEqual([env.id]);
    expect(left[0]!.attempts).toBeGreaterThanOrEqual(1);
  }, 60_000);
});
