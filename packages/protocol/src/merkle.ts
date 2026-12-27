/**
 * The Merkle root over a set of 32-byte hex commitments: what a consent grant names as its object set, what an
 * admitted batch commits to, and what the shadow ledger anchors. Pure hashing, no signing and no I/O.
 */

import { sha256, toHex } from './cid.js';

const te = new TextEncoder();

const hexBytes = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

/**
 * Whether `h` spells a commitment the way `hashOf` writes one: 32 bytes, lower-case hex, nothing else. The root
 * below stays pure hashing over whatever leaves it is given, so the spelling is checked where a candidate is
 * admitted (the ledger's ingest, a batch under verification), and only that candidate is refused. Without the
 * check a malformed leaf respells silently: `parseInt` turns a bad pair into a byte, so `'0g'` repeated hashes
 * exactly like the all-zero leaf, and an upper-case respelling of the same bytes roots differently.
 */
export const isCanonicalCommitment = (h: string): boolean => /^[0-9a-f]{64}$/.test(h);

/** Binary Merkle root (hex) over 32-byte hex leaves, sorted so order cannot change it. Empty set → hash of nothing. */
export async function merkleRoot(leaves: readonly string[]): Promise<string> {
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
