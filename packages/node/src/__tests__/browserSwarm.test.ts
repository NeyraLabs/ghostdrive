/**
 * Browser-style peers (WebSockets + WebRTC + circuit relay, no TCP) exchanging a file through a Ghostdrive node
 * that only relays signalling. This runs the browser transports in Node: the transports are the same ones a
 * browser uses (node-datachannel provides WebRTC here).
 */
import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { Drive, KeyRing, MemoryBlockstore, readFile, bytesEqual } from '@ghostdrive/protocol';
import { createBrowserPeer, type BrowserPeer } from '@ghostdrive/swarm';
import { GhostNode } from '../host.js';

const cleanup: { stop(): Promise<void> }[] = [];
afterAll(async () => { await Promise.all(cleanup.map((c) => c.stop().catch(() => undefined))); });

async function waitFor(cond: () => boolean, ms = 15_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function relayNode(): Promise<GhostNode> {
  const node = await GhostNode.create({
    listen: ['/ip4/127.0.0.1/tcp/0', '/ip4/127.0.0.1/tcp/0/ws'],
    identitySeed: new Uint8Array(randomBytes(32)),
    vaultRoot: new Uint8Array(randomBytes(32)),
    blocks: new MemoryBlockstore(),
  });
  cleanup.push(node);
  return node;
}

async function browser(bootstrap: string): Promise<BrowserPeer> {
  const peer = await createBrowserPeer({ blocks: new MemoryBlockstore(), bootstrap: [bootstrap] });
  cleanup.push(peer);
  return peer;
}

describe('browser swarm through a relay', () => {
  it('two browsers share a file over direct WebRTC; the node only relays signalling', async () => {
    const relay = await relayNode();
    const ws = relay.addresses.find((a) => a.includes('/ws/'));
    expect(ws).toBeDefined();

    const alice = await browser(ws as string);
    const bob = await browser(ws as string);
    // Each browser reserves a relay slot, which gives it a dialable /p2p-circuit/webrtc address.
    await waitFor(() => alice.addresses().some((a) => a.includes('/p2p-circuit/webrtc')));
    await waitFor(() => bob.addresses().some((a) => a.includes('/p2p-circuit')));

    const drive = new Drive(alice.network, await KeyRing.fromSignature(new Uint8Array(randomBytes(65))));
    const data = new Uint8Array(randomBytes(700_000));
    const put = await drive.putFile(data, { name: 'clip.mp4', mime: 'video/mp4' });
    await alice.network.reprovideAll();
    await new Promise((r) => setTimeout(r, 1500));

    // Bob knows only the capability. He finds Alice through the DHT and fetches every block from her.
    const got = await readFile(bob.network, put.capString);
    expect(bytesEqual(got.bytes, data)).toBe(true);
    expect(got.manifest.name).toBe('clip.mp4');

    const blocks = put.manifest.chunks.length + 1;
    expect(alice.exchange.stats.served).toBe(blocks);
    expect(bob.exchange.stats.fetched).toBe(blocks);
    expect(relay.exchange.stats.served).toBe(0); // the node never held or served the file

    // The data path is a direct WebRTC connection, not the relay.
    const toAlice = bob.libp2p.getConnections(alice.libp2p.peerId);
    expect(toAlice.some((c) => c.remoteAddr.toString().includes('/webrtc') && !c.limits)).toBe(true);
  }, 90_000);

  it('a browser reads a file stored on the node itself over WebSockets', async () => {
    const node = await relayNode();
    const ws = node.addresses.find((a) => a.includes('/ws/')) as string;
    const put = await node.drive.putFile(new Uint8Array(randomBytes(200_000)), { name: 'doc.pdf' });
    const reader = await browser(ws);
    await waitFor(() => reader.libp2p.getPeers().length > 0);
    const got = await readFile(reader.network, put.cap);
    expect(got.manifest.name).toBe('doc.pdf');
    expect(node.exchange.stats.served).toBeGreaterThan(0);
  }, 60_000);
});
