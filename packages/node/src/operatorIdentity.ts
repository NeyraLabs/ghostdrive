/** A node's operator identity (services and receipts a node signs as an operator): derived from its own seed, so a storage-only node has one too. */
import { Identity, sha256 } from '@ghostdrive/protocol';
import type { Repo } from './repo.js';

export async function operatorIdentity(repo: Pick<Repo, 'identitySeed'>): Promise<Identity> {
  const label = new TextEncoder().encode('ghostdrive/network-ai/operator/v1');
  const material = new Uint8Array(label.length + repo.identitySeed.length);
  material.set(label); material.set(repo.identitySeed, label.length);
  return Identity.fromSeed(await sha256(material));
}
