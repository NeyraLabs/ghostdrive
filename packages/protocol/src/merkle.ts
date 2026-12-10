/**
 * The Merkle root over a set of 32-byte hex commitments: what a consent grant names as its object set, what an
 * admitted batch commits to, and what the shadow ledger anchors. Pure hashing, no signing and no I/O.
 */

import { sha256, toHex } from './cid.js';

const te = new TextEncoder();

const hexBytes = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

/** A leaf as commitments are written: 32 bytes, lowercase hex, nothing else. */
const LEAF = /^[0-9a-f]{64}$/;

/** Binary Merkle root (hex) over 32-byte hex leaves, sorted so order cannot change it. Empty set → hash of nothing. */
export async function merkleRoot(leaves: readonly string[]): Promise<string> {
  // A leaf that is not canonical hex must not reach the hash: the lax parse above read '0z' as the zero byte,
  // so a respelled leaf collided with the all-zero commitment, and an uppercase respelling sorted elsewhere and
  // rooted the same set differently.
  for (const leaf of leaves) if (!LEAF.test(leaf)) throw new Error('merkle leaves must be 32-byte lowercase hex');
  if (leaves.length === 0) return toHex(await sha256(te.encode('drive369/v3/merkle/empty')));
  let level = [...leaves].sort();
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const l = level[i] as string;
      const r = level[i + 1] ?? l;
      next.push(toHex(await sha256(new Uint8Array([...te.encode('drive369/v3/merkle/node'), ...hexBytes(l), ...hexBytes(r)]))));
    }
    level = next;
  }
  return level[0] as string;
}
