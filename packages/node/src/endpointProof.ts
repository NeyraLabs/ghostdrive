/**
 * Endpoint ownership: /ghostdrive/provider-id/1.0.0
 *
 * A ProviderRegistry listing is a wallet plus a libp2p endpoint, and nothing on-chain stops a wallet from listing an
 * endpoint (a peer id) it does not run. Such a squatter could never accept a deal for that node, but every owner that
 * picked it would pay gas for an approve, a createDeal and a cancel, and the honest node would get offers for a wallet
 * that is not its own.
 *
 * So before opening a deal, the owner asks the endpoint who it is. Noise has already authenticated the remote peer id
 * when the dial to …/p2p/<peer id> succeeds; the provider then signs (EIP-191, its deal wallet)
 *
 *   ghostdrive provider-id v1 / peer <its peer id> / escrow <escrow> / nonce <32 random bytes from the owner>
 *
 * and the owner accepts the listing only if the signer is the listed wallet. The nonce makes every answer fresh, so a
 * signature cannot be replayed by another node. One request per stream: → frame JSON, ← frame JSON.
 *
 * The answer may also name the provider's operator (protocol cohorts.ts): who runs this node, so owners can keep at
 * most m shards of a file with one operator. It travels inside the Noise-authenticated stream from the proven peer,
 * outside the signed text (older owners still verify), and is only ever trusted to group providers, never to split them.
 */

import { randomBytes } from 'node:crypto';
import type { Libp2p, Stream } from '@libp2p/interface';
import { lpStream } from '@libp2p/utils';
import { multiaddr } from '@multiformats/multiaddr';
import { z } from 'zod';
import { recoverMessageAddress, type Account, type Address, type Chain, type Transport, type WalletClient } from 'viem';
import { cohortLabel } from '@ghostdrive/protocol';
import { peerIdOf, type ProviderListing } from './market.js';

export const PROVIDER_ID_PROTOCOL = '/ghostdrive/provider-id/1.0.0';
const MAX_FRAME = 1024;

const requestSchema = z.object({ v: z.literal(1), escrow: z.string().regex(/^0x[0-9a-fA-F]{40}$/), nonce: z.string().regex(/^[0-9a-f]{64}$/) });
const replySchema = z.object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/), signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/), operator: z.string().max(64).optional() });

export function providerIdMessage(peerId: string, escrow: string, nonce: string): string {
  return `ghostdrive provider-id v1\npeer ${peerId}\nescrow ${escrow.toLowerCase()}\nnonce ${nonce}`;
}

/** Provider side: answers who-are-you requests with the deal wallet's signature, and its operator when it has one. */
export async function serveProviderId(node: Libp2p, walletClient: WalletClient<Transport, Chain | undefined, Account>, operator?: string, timeoutMs = 10_000): Promise<void> {
  const op = cohortLabel(operator);
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 2_147_483_647) : 10_000;
  await node.handle(PROVIDER_ID_PROTOCOL, (stream: Stream) => {
    void (async () => {
      const lp = lpStream(stream, { maxDataLength: MAX_FRAME });
      // One deadline for the whole answer: a signer (or a peer that stops reading) that hangs must not hold
      // one of the 16 inbound slots for good, or honest owners can no longer verify this node.
      const signal = AbortSignal.timeout(timeout);
      const deadline = new Promise<never>((_, reject) => {
        const fail = (): void => reject(new Error('provider-id answer timed out'));
        if (signal.aborted) fail(); else signal.addEventListener('abort', fail, { once: true });
      });
      try {
        await Promise.race([(async () => {
          const req = requestSchema.parse(JSON.parse(new TextDecoder().decode((await lp.read({ signal })).subarray())));
          const signature = await walletClient.signMessage({ account: walletClient.account, message: providerIdMessage(node.peerId.toString(), req.escrow, req.nonce) });
          await lp.write(new TextEncoder().encode(JSON.stringify({ address: walletClient.account.address, signature, ...(op ? { operator: op } : {}) })), { signal });
          await stream.close();
        })(), deadline]);
      } catch (err) {
        stream.abort(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  }, { maxInboundStreams: 16 });
}

export class EndpointProofError extends Error {
  override readonly name = 'EndpointProofError';
}

/**
 * Owner side: resolves when the node at `listing.endpoint` proves it is run by `listing.address`, with the operator it
 * declared (null: none), and throws EndpointProofError otherwise (unreachable, no answer, another wallet, or a bad
 * signature).
 */
export async function verifyProviderEndpoint(node: Libp2p, listing: ProviderListing, escrow: Address, timeoutMs = 15_000): Promise<{ operator: string | null }> {
  const peer = peerIdOf(listing.endpoint);
  if (!peer) throw new EndpointProofError(`endpoint ${listing.endpoint} names no peer id`);
  const nonce = randomBytes(32).toString('hex');
  const signal = AbortSignal.timeout(timeoutMs);
  let reply: z.infer<typeof replySchema>;
  try {
    // The dial fails unless the remote proves (Noise) that it holds the key of `peer`; the signed message names
    // `peer` too, so an answer from any other node recovers to the wrong wallet.
    const stream = await node.dialProtocol(multiaddr(listing.endpoint), PROVIDER_ID_PROTOCOL, { signal });
    const lp = lpStream(stream, { maxDataLength: MAX_FRAME });
    await lp.write(new TextEncoder().encode(JSON.stringify({ v: 1, escrow, nonce })), { signal });
    reply = replySchema.parse(JSON.parse(new TextDecoder().decode((await lp.read({ signal })).subarray())));
    await stream.close().catch(() => undefined);
  } catch (err) {
    if (err instanceof EndpointProofError) throw err;
    throw new EndpointProofError(`${listing.endpoint} did not prove its wallet: ${err instanceof Error ? err.message : String(err)}`);
  }
  const signer = await recoverMessageAddress({ message: providerIdMessage(peer, escrow, nonce), signature: reply.signature as `0x${string}` })
    .catch(() => null);
  if (!signer || signer.toLowerCase() !== listing.address.toLowerCase()) {
    throw new EndpointProofError(`${peer} is run by ${signer ?? 'an unknown wallet'}, not the listed ${listing.address}`);
  }
  return { operator: cohortLabel(reply.operator) };
}
