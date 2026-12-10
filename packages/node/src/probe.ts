/**
 * `ghostdrive check <multiaddr>`: dial a node from a throwaway peer and report what it offers. Used after setting
 * up a relay to prove, from another machine, that browsers will be able to use it: the address
 * resolves and answers, the handshake completes, ping works, and the node speaks the relay hop protocol, the
 * Ghostdrive DHT and block exchange. No repository, no keys, nothing stored.
 */

import { createLibp2p } from 'libp2p';
import { tcp } from '@libp2p/tcp';
import { webSockets } from '@libp2p/websockets';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { identify, type Identify } from '@libp2p/identify';
import type { IdentifyResult } from '@libp2p/interface';
import { ping, type Ping } from '@libp2p/ping';
import { multiaddr } from '@multiformats/multiaddr';
import { BLOCK_PROTOCOL, RENDEZVOUS_PROTOCOL } from '@ghostdrive/swarm';
import { DHT_PROTOCOL } from './host.js';

/** What browsers need from a relay (circuit relay v2 hop) and what every Ghostdrive node serves. */
export const RELAY_HOP_PROTOCOL = '/libp2p/circuit/relay/0.2.0/hop';

/**
 * Whether the address itself is a secure WebSocket (`wss`, or `tls` then `ws`, optionally naming the TLS
 * server with `sni`): read from the multiaddr's protocol components, so a plain `ws` address whose host
 * happens to be named `wss` (a single-label DNS name) is not mistaken for a secure one.
 */
export function isSecureWebSocketAddress(addr: string): boolean {
  const names = [...multiaddr(addr).getComponents()].map((c) => c.name);
  return names.some((n, i) => n === 'wss' || (n === 'tls' && (names[i + 1] === 'ws' || (names[i + 1] === 'sni' && names[i + 2] === 'ws'))));
}

export interface ProbeReport {
  readonly addr: string;
  readonly peerId: string;
  /** Round trip of one libp2p ping, in milliseconds. */
  readonly rttMs: number;
  /** Every protocol the node announced in identify. */
  readonly protocols: readonly string[];
  /** Addresses the node announces for itself (what browsers put in their relayed addresses). */
  readonly announced: readonly string[];
  /** Browsers behind NAT can reserve a slot and signal WebRTC through this node. */
  readonly relay: boolean;
  /** Joins the Ghostdrive DHT (bootstrap peer). */
  readonly dht: boolean;
  /** Serves blocks. */
  readonly blocks: boolean;
  /** Presence for the owner's devices. */
  readonly rendezvous: boolean;
  /** Browsers on an https page can only open `wss://`; a public relay must be reachable this way. */
  readonly secureWebSocket: boolean;
  /** Everything a public relay for browser clients needs. */
  readonly ok: boolean;
}

export async function probePeer(addr: string, opts: { timeoutMs?: number } = {}): Promise<ProbeReport> {
  const ma = multiaddr(addr);
  if (!/\/p2p\/[A-Za-z0-9]+$/.test(addr)) throw new Error('the address must end in /p2p/<peer id> (print it with `ghostdrive addr` on the node)');
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const libp2p = await createLibp2p<{ identify: Identify; ping: Ping }>({
    addresses: { listen: [] },
    transports: [tcp(), webSockets()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    connectionGater: { denyDialMultiaddr: () => false },
    services: { identify: identify(), ping: ping() },
  });
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    // libp2p identifies every new connection by itself; wait for that result instead of opening a second stream.
    const identified = new Promise<IdentifyResult>((resolve, reject) => {
      const onIdentify = (e: CustomEvent<IdentifyResult>): void => {
        if (e.detail.peerId.toString() !== ma.toString().split('/p2p/').pop()) return;
        libp2p.removeEventListener('peer:identify', onIdentify);
        resolve(e.detail);
      };
      libp2p.addEventListener('peer:identify', onIdentify);
      signal.addEventListener('abort', () => { libp2p.removeEventListener('peer:identify', onIdentify); reject(new Error(`no identify answer within ${timeoutMs} ms`)); }, { once: true });
    });
    const connection = await libp2p.dial(ma, { signal });
    const id = await identified;
    const rttMs = await libp2p.services.ping.ping(connection.remotePeer, { signal });
    const protocols = [...id.protocols].sort();
    const announced = id.listenAddrs.map((a) => a.toString()).sort();
    const has = (p: string): boolean => protocols.includes(p);
    const secureWebSocket = isSecureWebSocketAddress(addr);
    const relay = has(RELAY_HOP_PROTOCOL);
    const dht = has(DHT_PROTOCOL);
    const blocks = protocols.some((p) => p === BLOCK_PROTOCOL || p.startsWith('/ghostdrive/block/'));
    const rendezvous = has(RENDEZVOUS_PROTOCOL);
    return {
      addr, peerId: connection.remotePeer.toString(), rttMs, protocols, announced,
      relay, dht, blocks, rendezvous, secureWebSocket,
      ok: relay && dht && blocks && secureWebSocket,
    };
  } finally {
    try { await libp2p.stop(); } catch { /* already down */ }
  }
}

/** The report as lines for a terminal. */
export function formatProbe(r: ProbeReport): string {
  const mark = (b: boolean): string => (b ? 'ok  ' : 'NO  ');
  return [
    `peer     ${r.peerId}`,
    `ping     ${r.rttMs} ms`,
    `${mark(r.secureWebSocket)} secure websocket address (wss / tls/ws): browsers on https can connect`,
    `${mark(r.relay)} circuit relay: browsers behind NAT can reserve and signal WebRTC`,
    `${mark(r.dht)} ghostdrive DHT: devices find each other through this node`,
    `${mark(r.blocks)} block exchange`,
    `${mark(r.rendezvous)} rendezvous (presence)`,
    r.announced.length === 0 ? 'announces nothing (set announce in config.json, or init --public <host>)' : 'announces',
    ...r.announced.map((a) => `  ${a}`),
    r.ok ? 'OK: this node can serve as a public relay and bootstrap peer' : 'NOT OK as a public relay: fix the lines marked NO',
  ].join('\n');
}
