/**
 * Read-only block store backed by public IPFS gateways (trustless: every block is verified).
 * Because v3 blocks are plain raw IPFS blocks, a block pinned anywhere in the IPFS network can be fetched
 * here with `?format=raw` and checked against its CID before anything else happens.
 */

import { verifyBlock, parseCID } from './cid.js';
import type { Blockstore } from './blockstore.js';

export const DEFAULT_GATEWAYS: readonly string[] = Object.freeze([
  'https://w3s.link',
  'https://ipfs.io',
  'https://dweb.link',
  'https://cloudflare-ipfs.com',
]);

export interface GatewayOptions {
  readonly gateways?: readonly string[];
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export class GatewayBlockstore implements Blockstore {
  private readonly gateways: readonly string[];
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GatewayOptions = {}) {
    this.gateways = options.gateways ?? DEFAULT_GATEWAYS;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 0 || this.timeoutMs > 4_294_967_295) throw new RangeError('gateway timeoutMs must be an integer from 0 to 4294967295');
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  async get(cid: string): Promise<Uint8Array | undefined> {
    parseCID(cid);
    for (const gw of this.gateways) {
      try {
        const res = await this.fetchImpl(`${gw.replace(/\/$/, '')}/ipfs/${cid}?format=raw`, {
          headers: { Accept: 'application/vnd.ipld.raw' },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) continue;
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (await verifyBlock(bytes, cid)) return bytes;
      } catch {
        // try the next gateway
      }
    }
    return undefined;
  }

  async has(cid: string): Promise<boolean> {
    return (await this.get(cid)) !== undefined;
  }

  put(): Promise<void> { return Promise.reject(new Error('GatewayBlockstore is read-only; use a pinner to publish')); }
  delete(): Promise<void> { return Promise.resolve(); }
  async *keys(): AsyncIterable<string> { /* a gateway cannot enumerate */ }
}

/** Something that can make a block durable on IPFS (Pinata, web3.storage, a kubo node, …). */
export interface Pinner {
  /** Pins `bytes` and resolves with the CID the service reports; implementations must reject on mismatch. */
  pinBlock(cid: string, bytes: Uint8Array): Promise<{ cid: string; provider: string }>;
}
