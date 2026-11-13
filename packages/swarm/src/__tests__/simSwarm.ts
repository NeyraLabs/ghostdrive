/**
 * A simulated swarm for NetworkBlockstore: peers with their own round trip, link speed and honesty, behind the same
 * calls the real BlockExchange answers (fetchManyFrom, takeTransportFailure, takeRejected). Blocks are tiny in memory
 * but cost `blockBytes` on the simulated link, so a run is fast and the timing still follows the link model.
 */
import type { Libp2p, PeerId } from '@libp2p/interface';
import type { Blockstore } from '@ghostdrive/protocol';
import type { BlockExchange, FetchOptions } from '../exchange.js';

export interface SimProfile {
  /** One round trip, ms (paid once per want-list). */
  readonly rttMs: number;
  /** Link speed, bytes per ms (1000 = 1 MB/s). */
  readonly bytesPerMs: number;
  /** Never answers: every request runs into its timeout (or is cancelled). */
  readonly dead?: boolean;
  /** Answers with wrong bytes: every block fails verification. */
  readonly liar?: boolean;
  /** Holds only these CIDs (default: all). */
  readonly has?: ReadonlySet<string>;
}

class SimPeer {
  constructor(readonly id: string) {}
  toString(): string { return this.id; }
  equals(o: unknown): boolean { return o instanceof SimPeer && o.id === this.id; }
}

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal?.aborted) { resolve(); return; }
  const t = setTimeout(resolve, Math.max(0, ms));
  signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

export class MemStore implements Blockstore {
  readonly blocks = new Map<string, Uint8Array>();
  async put(cid: string, bytes: Uint8Array): Promise<void> { this.blocks.set(cid, bytes); }
  async get(cid: string): Promise<Uint8Array | undefined> { return this.blocks.get(cid); }
  async has(cid: string): Promise<boolean> { return this.blocks.has(cid); }
  async delete(cid: string): Promise<void> { this.blocks.delete(cid); }
  async *keys(): AsyncIterable<string> { yield* this.blocks.keys(); }
}

export interface SimSwarm {
  readonly node: Libp2p;
  readonly exchange: BlockExchange;
  readonly peers: PeerId[];
  /** Per peer: CIDs in the order they were asked for, and bytes served. */
  readonly asked: Map<string, string[]>;
  readonly served: Map<string, number>;
  /** Requests cancelled by the caller before they finished. */
  cancelled: number;
}

export function simSwarm(profiles: readonly SimProfile[], blockBytes = 256 * 1024): SimSwarm {
  const peers = profiles.map((_, i) => new SimPeer(`peer-${i}`) as unknown as PeerId);
  const self = new SimPeer('self') as unknown as PeerId;
  const linkFree = new Map<string, number>();
  const transport = new Set<string>();
  const rejected = new Map<string, number>();
  const asked = new Map<string, string[]>();
  const served = new Map<string, number>();
  const sim: SimSwarm = { node: undefined as unknown as Libp2p, exchange: undefined as unknown as BlockExchange, peers, asked, served, cancelled: 0 };

  const exchange = {
    async fetchManyFrom(peer: PeerId, cids: readonly string[], timeoutMs = 10_000, options: FetchOptions = {}): Promise<Map<string, Uint8Array>> {
      const key = peer.toString();
      const p = profiles[peers.findIndex((x) => x.toString() === key)];
      const out = new Map<string, Uint8Array>();
      if (!p) return out;
      const { signal, onBlock } = options;
      asked.set(key, [...(asked.get(key) ?? []), ...cids]);
      const stop = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
      const ended = (): Map<string, Uint8Array> => {
        if (signal?.aborted) sim.cancelled += 1; else transport.add(key);
        linkFree.set(key, Date.now());
        return out;
      };
      if (p.dead) { await sleep(timeoutMs, stop); return ended(); }
      const held = cids.filter((c) => !p.has || p.has.has(c));
      // The link carries one transfer at a time: a want-list waits for the ones ahead of it on the same peer.
      const start = Math.max(Date.now(), linkFree.get(key) ?? 0);
      const per = blockBytes / p.bytesPerMs;
      linkFree.set(key, start + p.rttMs + held.length * per);
      await sleep(start + p.rttMs - Date.now(), stop);
      for (let i = 0; i < held.length; i++) {
        await sleep(start + p.rttMs + (i + 1) * per - Date.now(), stop);
        if (stop.aborted) return ended();
        const c = held[i]!;
        if (p.liar) { rejected.set(key, (rejected.get(key) ?? 0) + 1); continue; }
        const block = new TextEncoder().encode(c);
        out.set(c, block);
        served.set(key, (served.get(key) ?? 0) + blockBytes);
        onBlock?.(c, block);
      }
      return out;
    },
    takeTransportFailure(peer: PeerId): boolean { return transport.delete(peer.toString()); },
    takeRejected(peer: PeerId): number { const n = rejected.get(peer.toString()) ?? 0; rejected.delete(peer.toString()); return n; },
  };

  const node = {
    peerId: self,
    getPeers: () => peers,
    contentRouting: {
      provide: async () => undefined,
      // eslint-disable-next-line require-yield
      findProviders: async function* () { /* no DHT in the simulation */ },
    },
    peerStore: { merge: async () => undefined },
  };
  (sim as { node: unknown }).node = node;
  (sim as { exchange: unknown }).exchange = exchange;
  return sim;
}

/** Reads `n` blocks the way readFile does: `concurrency` gets in flight, results by index. */
export async function readBlocks(store: Blockstore, cids: readonly string[], concurrency = 32): Promise<(Uint8Array | undefined)[]> {
  const out = new Array<Uint8Array | undefined>(cids.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, cids.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= cids.length) return;
      out[i] = await store.get(cids[i]!);
    }
  }));
  return out;
}

export const blockIds = (n: number): string[] => Array.from({ length: n }, (_, i) => `blk-${String(i).padStart(5, '0')}`);
