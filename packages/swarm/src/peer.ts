/**
 * A Ghostdrive peer that runs in a browser: WebSockets to reach nodes, WebRTC for direct browser-to-browser
 * links, and circuit relays (on any node) to signal WebRTC through NATs. It joins the Ghostdrive DHT as a client
 * and serves the blocks it holds over /ghostdrive/block/1.0.0, so readers become seeders here too.
 */
import { createLibp2p } from 'libp2p';
import type { Libp2p, PeerId } from '@libp2p/interface';
import { webSockets } from '@libp2p/websockets';
import { webRTC } from '@libp2p/webrtc';
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { identify } from '@libp2p/identify';
import { ping } from '@libp2p/ping';
import { kadDHT, passthroughMapper } from '@libp2p/kad-dht';
import { bootstrap } from '@libp2p/bootstrap';
import { gossipsub } from '@libp2p/gossipsub';
import { multiaddr } from '@multiformats/multiaddr';
import { generateKeyPairFromSeed } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { VerifyingBlockstore, type Blockstore } from '@ghostdrive/protocol';
import { BlockExchange } from './exchange.js';
import { NetworkBlockstore } from './networkBlockstore.js';
import { pageMayDial } from './dialPolicy.js';

/** The slice of gossipsub the peer and the topic carriers built on it use (so tests and the node can pass their own). */
export interface PubSubLike {
  readonly topicValidators: Map<string, (peer: PeerId, msg: { topic: string; data: Uint8Array }) => unknown>;
  subscribe(topic: string): void;
  unsubscribe(topic: string): void;
  getTopics(): string[];
  publish(topic: string, data?: Uint8Array): Promise<unknown>;
  addEventListener(type: 'message', fn: (ev: CustomEvent<{ topic: string; data: Uint8Array }>) => void): void;
  removeEventListener(type: 'message', fn: (ev: CustomEvent<{ topic: string; data: Uint8Array }>) => void): void;
}

export const DHT_PROTOCOL = '/ghostdrive/kad/1.0.0';

export interface BrowserPeerOptions {
  /** Block store for blocks this peer holds (IndexedDB in browsers, memory in tests). */
  readonly blocks: Blockstore;
  /**
   * 32 bytes the peer's key is made from, so its peer id stays the same from session to session: a link made in
   * advance names its host before the host is online (peerIdOfSeed). Without it the key is new each time.
   */
  readonly seed?: Uint8Array;
  /** Node multiaddrs to bootstrap from, e.g. a local node's ws address or a public relay. */
  readonly bootstrap?: readonly string[];
  /**
   * Which addresses to dial. 'page' (default): what a page's CSP lets it open (dialPolicy.ts), so the local node
   * on 127.0.0.1 and public wss relays, never LAN or VPN addresses other nodes announce. 'any': everything,
   * for tests outside a page. 'public': libp2p's default (no private addresses at all).
   */
  readonly dialPolicy?: 'page' | 'any' | 'public';
  /** A provider record for one of our blocks reached the DHT (`fresh`: just written, not a re-announce). */
  readonly onAnnounced?: (cid: string, fresh: boolean) => void;
  /** A block of ours was sent to a peer. */
  readonly onServed?: (peer: string, cid: string, bytes: number) => void;
}

export interface BrowserPeer {
  readonly libp2p: Libp2p;
  readonly local: Blockstore;
  readonly exchange: BlockExchange;
  /** Local first, then the swarm. Hand this to Drive / readFile. */
  readonly network: NetworkBlockstore;
  /** Gossipsub for the topics a product built on the swarm carries. */
  readonly pubsub: PubSubLike;
  readonly peerId: string;
  dial(addr: string): Promise<void>;
  /** Our dialable addresses, including relayed WebRTC ones once a relay reservation exists. */
  addresses(): string[];
  stop(): Promise<void>;
}

/** The peer id a peer made from this seed has (createBrowserPeer `seed`), without starting it. */
export async function peerIdOfSeed(seed: Uint8Array): Promise<string> {
  return peerIdFromPrivateKey(await generateKeyPairFromSeed('Ed25519', seed)).toString();
}

export async function createBrowserPeer(opts: BrowserPeerOptions): Promise<BrowserPeer> {
  const policy = opts.dialPolicy ?? 'page';
  const libp2p = await createLibp2p({
    ...(opts.seed ? { privateKey: await generateKeyPairFromSeed('Ed25519', opts.seed) } : {}),
    addresses: { listen: ['/p2p-circuit', '/webrtc'] },
    transports: [webSockets(), webRTC(), circuitRelayTransport()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    // libp2p refuses private addresses by default; a local node lives on 127.0.0.1, so the page's own rule decides
    connectionGater: policy === 'page' ? { denyDialMultiaddr: (ma) => !pageMayDial(ma.toString()) } : policy === 'any' ? { denyDialMultiaddr: () => false } : {},
    // a page holds a few connections, not a node's fifty parallel dials
    connectionManager: { maxParallelDials: 8, maxDialQueueLength: 100 },
    peerDiscovery: opts.bootstrap && opts.bootstrap.length > 0 ? [bootstrap({ list: [...opts.bootstrap] })] : [],
    services: {
      identify: identify(),
      ping: ping(),
      dht: kadDHT({ protocol: DHT_PROTOCOL, clientMode: true, peerInfoMapper: passthroughMapper }),
      // topics of a product built on the swarm only: a page publishes even before it has mesh peers, and never hears
      // its own messages back
      pubsub: gossipsub({ allowPublishToZeroTopicPeers: true, emitSelf: false }),
    },
  });
  const local = new VerifyingBlockstore(opts.blocks);
  const exchange = new BlockExchange(libp2p, local, opts.onServed ? { onServed: opts.onServed } : {});
  let network!: NetworkBlockstore;
  try {
    await exchange.start();
    network = new NetworkBlockstore(libp2p, local, exchange, opts.onAnnounced ? { onAnnounced: opts.onAnnounced } : {});
  } catch (err) {
    // The caller never gets a handle to a peer that failed to start, so nothing else can stop it:
    // a started libp2p left running would keep its listeners, DHT and gossipsub alive unseen.
    await exchange.stop().catch(() => undefined);
    await libp2p.stop().catch(() => undefined);
    throw err;
  }
  return {
    libp2p,
    local,
    exchange,
    network,
    pubsub: libp2p.services.pubsub as unknown as PubSubLike,
    peerId: libp2p.peerId.toString(),
    dial: async (addr) => { await libp2p.dial(multiaddr(addr), { signal: AbortSignal.timeout(15_000) }); },
    addresses: () => libp2p.getMultiaddrs().map((m) => m.toString()),
    stop: async () => {
      await exchange.stop().catch(() => undefined);
      await libp2p.stop();
    },
  };
}
