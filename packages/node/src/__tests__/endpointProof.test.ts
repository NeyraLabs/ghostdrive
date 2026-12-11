import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createWalletClient, http } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { MemoryBlockstore } from '@ghostdrive/protocol';
import { GhostNode } from '../host.js';
import { EndpointProofError, serveProviderId, verifyProviderEndpoint } from '../endpointProof.js';
import type { ProviderListing } from '../market.js';

const nodes: GhostNode[] = [];
async function spawn(): Promise<GhostNode> {
  const n = await GhostNode.create({
    listen: ['/ip4/127.0.0.1/tcp/0'], identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)), blocks: new MemoryBlockstore(),
  });
  nodes.push(n);
  return n;
}
afterAll(async () => { await Promise.all(nodes.map((n) => n.stop())); });

const wallet = () => createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), transport: http('http://127.0.0.1:1') });
const escrow = '0x00000000000000000000000000000000000000e5' as const;
const listing = (address: `0x${string}`, endpoint: string): ProviderListing => ({ address, endpoint, stake: 1n, pricePerGiBEpoch: 1n, capacityGiB: 1, region: 'ZZ' });

describe('endpoint ownership proof', () => {
  it('accepts the wallet that runs the node and refuses squatters and silent nodes', async () => {
    const owner = await spawn();
    const provider = await spawn();
    const silent = await spawn();
    const honest = wallet();
    await serveProviderId(provider.libp2p, honest);
    const endpoint = provider.addresses[0] as string;

    expect(await verifyProviderEndpoint(owner.libp2p, listing(honest.account.address, endpoint), escrow)).toEqual({ operator: null });
    // Another wallet listing this node's endpoint.
    await expect(verifyProviderEndpoint(owner.libp2p, listing(wallet().account.address, endpoint), escrow)).rejects.toThrow(/not the listed/);
    // A node that does not answer the protocol.
    await expect(verifyProviderEndpoint(owner.libp2p, listing(honest.account.address, silent.addresses[0] as string), escrow, 3000)).rejects.toThrow(EndpointProofError);
    // An endpoint that claims this node's peer id at another node's address: Noise fails the dial (checked from a
    // fresh owner, since libp2p reuses an existing connection to a known peer id whatever the address).
    const fresh = await spawn();
    const forged = `${(silent.addresses[0] as string).split('/p2p/')[0]}/p2p/${provider.peerId}`;
    await expect(verifyProviderEndpoint(fresh.libp2p, listing(honest.account.address, forged), escrow, 3000)).rejects.toThrow(EndpointProofError);
  }, 30_000);

  it('tells the owner who runs the node, and drops a label that is not one', async () => {
    const owner = await spawn();
    const provider = await spawn();
    const odd = await spawn();
    const w1 = wallet();
    const w2 = wallet();
    await serveProviderId(provider.libp2p, w1, 'Example-Operator');
    await serveProviderId(odd.libp2p, w2, 'not a label');
    expect(await verifyProviderEndpoint(owner.libp2p, listing(w1.account.address, provider.addresses[0] as string), escrow)).toEqual({ operator: 'example-operator' });
    expect(await verifyProviderEndpoint(owner.libp2p, listing(w2.account.address, odd.addresses[0] as string), escrow)).toEqual({ operator: null });
  }, 30_000);
});

describe('verifyProviderEndpoint: a failed exchange aborts its stream', () => {
  it('aborts instead of leaving the stream open when the write times out', async () => {
    // A stream whose send never drains: lp.write waits for 'drain' until the caller's signal fires.
    class StuckStream extends EventTarget {
      readonly log = Object.assign(() => undefined, { error: () => undefined });
      readonly remoteWriteStatus = 'writable';
      readonly readBufferLength = 0;
      aborted: Error | undefined;
      send(): boolean { return false; }
      push(): void { /* nothing arrives */ }
      closeRead(): void { /* no-op */ }
      async close(): Promise<void> { /* no-op */ }
      abort(err: Error): void { this.aborted = err; }
    }
    const stream = new StuckStream();
    const node = { dialProtocol: async () => stream };
    const endpoint = '/ip4/127.0.0.1/tcp/4001/p2p/12D3KooWGD49f4LkQfhfuLrE3G4yjkvqcF6yQYSaWW3wR93afAzK';
    await expect(verifyProviderEndpoint(node as never, listing(escrow, endpoint), escrow, 50)).rejects.toThrow(EndpointProofError);
    expect(stream.aborted).toBeInstanceOf(Error);
  });
});
