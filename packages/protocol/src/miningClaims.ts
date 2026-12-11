/**
 * The claims tree for MiningVault.sol. Leaves and pair hashing match OpenZeppelin's MerkleProof:
 *
 *   cumulative leaf = keccak256(keccak256(abi.encode(address account, uint256 cumulative)))        (64-byte preimage)
 *   note leaf       = keccak256(keccak256(abi.encode(address note, uint64 epoch, uint256 amount)))  (96-byte preimage)
 *   node            = keccak256(min(a, b) ‖ max(a, b))
 *
 * Two kinds of leaf live in one tree. A cumulative leaf is an account's TOTAL DRIVE earned since genesis (in wei), so
 * one claim with the latest proof pays everything earned so far, however many epochs and however small each share
 * (down to 1 wei); the vault remembers how much each account has taken. A note leaf (miningNotes.ts) is one epoch's
 * amount for a one-time address nobody can link to a contributor; the vault remembers the leaf as spent and pays the
 * recipient the note's owner names. The two preimages differ in length, so no note can be mistaken for an account.
 *
 * `total` is what the root declares to the contract: every cumulative entitlement plus every note ever issued, this
 * epoch's and earlier ones' (`priorNotesTotal`), because old notes stay claimable against their own epoch's root.
 */
import { keccak_256 } from '@noble/hashes/sha3.js';
import type { Note } from './miningNotes.js';

export type Address = `0x${string}`;
export type Hex32 = `0x${string}`;

const hex = (b: Uint8Array): Hex32 => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
const bytes = (h: string): Uint8Array => Uint8Array.from((h.slice(2).match(/../g) ?? []).map((x) => parseInt(x, 16)));

function word(v: bigint): Uint8Array {
  if (v < 0n || v >= 1n << 256n) throw new RangeError('uint256 out of range');
  return bytes(`0x${v.toString(16).padStart(64, '0')}`);
}

export function normalizeAddress(a: string): Address {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error(`not an address: ${a}`);
  return a.toLowerCase() as Address;
}

/** The leaf MiningVault.claim checks for (account, cumulative). */
export function claimLeaf(account: string, cumulative: bigint): Hex32 {
  const enc = new Uint8Array(64);
  enc.set(word(BigInt(normalizeAddress(account))), 0);
  enc.set(word(cumulative), 32);
  return hex(keccak_256(keccak_256(enc)));
}

/** The leaf MiningVault.claimNote checks for (note address, epoch, amount). */
export function noteLeaf(noteAddress: string, epoch: number | bigint, amount: bigint): Hex32 {
  const e = BigInt(epoch);
  if (e < 0n || e >= 1n << 64n) throw new RangeError('epoch out of range');
  const enc = new Uint8Array(96);
  enc.set(word(BigInt(normalizeAddress(noteAddress))), 0);
  enc.set(word(e), 32);
  enc.set(word(amount), 64);
  return hex(keccak_256(keccak_256(enc)));
}

const cmp = (a: Hex32, b: Hex32): number => (a < b ? -1 : a > b ? 1 : 0);
function pair(a: Hex32, b: Hex32): Hex32 {
  const [x, y] = cmp(a, b) <= 0 ? [a, b] : [b, a];
  const buf = new Uint8Array(64);
  buf.set(bytes(x), 0); buf.set(bytes(y), 32);
  return hex(keccak_256(buf));
}

export interface ClaimsTree {
  readonly root: Hex32;
  /** Sum of all cumulative entitlements and of every note ever issued: what the root declares to the contract. */
  readonly total: bigint;
  /** The notes committed in this root. */
  readonly notes: readonly Note[];
  proof(account: string): Hex32[];
  amount(account: string): bigint;
  noteProof(note: Note): Hex32[];
}

/** Builds the tree over cumulative entitlements and this epoch's notes. Zero amounts are left out. */
export function buildClaimsTree(entitlements: ReadonlyMap<string, bigint>, notes: readonly Note[] = [], priorNotesTotal = 0n): ClaimsTree {
  const rows = [...entitlements].map(([a, v]) => {
    if (v < 0n) throw new RangeError('entitlement must not be negative');
    return [normalizeAddress(a), v] as const;
  }).filter(([, v]) => v > 0n);
  if (new Set(rows.map(([a]) => a)).size !== rows.length) throw new Error('duplicate account');
  const kept = notes.filter((n) => {
    if (n.amount < 0n) throw new RangeError('note amount must not be negative');
    return n.amount > 0n;
  });
  if (priorNotesTotal < 0n) throw new RangeError('prior notes total must not be negative');
  const leaves = [
    ...rows.map(([a, v]) => ({ key: a, v, leaf: claimLeaf(a, v) })),
    ...kept.map((n) => ({ key: '', v: n.amount, leaf: noteLeaf(n.noteAddress, n.epoch, n.amount) })),
  ].sort((x, y) => cmp(x.leaf, y.leaf));
  if (new Set(leaves.map((l) => l.leaf)).size !== leaves.length) throw new Error('duplicate note');
  const layers: Hex32[][] = [leaves.map((l) => l.leaf)];
  while ((layers[layers.length - 1] as Hex32[]).length > 1) {
    const prev = layers[layers.length - 1] as Hex32[];
    const next: Hex32[] = [];
    for (let i = 0; i < prev.length; i += 2) next.push(i + 1 < prev.length ? pair(prev[i] as Hex32, prev[i + 1] as Hex32) : (prev[i] as Hex32));
    layers.push(next);
  }
  const root = (layers[layers.length - 1]?.[0] ?? `0x${'0'.repeat(64)}`);
  const index = new Map(leaves.map((l, i) => [l.leaf, i]));
  const leafOf = new Map(leaves.filter((l) => l.key).map((l) => [l.key, l.leaf]));
  const amounts = new Map(rows);
  const proofOf = (leaf: Hex32): Hex32[] => {
    let i = index.get(leaf);
    if (i === undefined) throw new Error('leaf is not in the tree');
    const out: Hex32[] = [];
    for (const layer of layers.slice(0, -1)) {
      const sib = i % 2 === 0 ? i + 1 : i - 1;
      if (sib < layer.length) out.push(layer[sib] as Hex32);
      i = Math.floor(i / 2);
    }
    return out;
  };
  return {
    root,
    total: rows.reduce((s, [, v]) => s + v, 0n) + kept.reduce((s, n) => s + n.amount, 0n) + priorNotesTotal,
    notes: kept,
    amount: (a) => amounts.get(normalizeAddress(a)) ?? 0n,
    proof(a) {
      const leaf = leafOf.get(normalizeAddress(a));
      if (!leaf) throw new Error('account has no entitlement');
      return proofOf(leaf);
    },
    noteProof: (n) => proofOf(noteLeaf(n.noteAddress, n.epoch, n.amount)),
  };
}

/** A root or proof element as buildClaimsTree writes it: `0x` and 64 lower-case hex digits, one spelling per value. */
const HEX32 = /^0x[0-9a-f]{64}$/;
const isHex32 = (v: unknown): v is Hex32 => typeof v === 'string' && HEX32.test(v);

/** MerkleProof.verify, for checking a proof before sending it. A malformed root, proof or amount is false, not a throw. */
export function verifyClaim(root: Hex32, account: string, cumulative: bigint, proof: readonly Hex32[]): boolean {
  // pair() reads a short element as zero-padded and a long one as truncated, so a respelled proof would
  // verify as a second spelling of the same proof; only the canonical spelling counts.
  if (!isHex32(root) || !proof.every(isHex32)) return false;
  try { return proof.reduce((h, p) => pair(h, p), claimLeaf(account, cumulative)) === root; } catch { return false; }
}

/** MerkleProof.verify for a note. */
export function verifyNoteClaim(root: Hex32, note: Note, proof: readonly Hex32[]): boolean {
  if (!isHex32(root) || !proof.every(isHex32)) return false;
  try { return proof.reduce((h, p) => pair(h, p), noteLeaf(note.noteAddress, note.epoch, note.amount)) === root; } catch { return false; }
}

/** Adds one epoch's allocations to the running totals (a new map; the old one is left as it was). */
export function accumulate(totals: ReadonlyMap<string, bigint>, allocations: ReadonlyMap<string, bigint>): Map<Address, bigint> {
  const out = new Map<Address, bigint>([...totals].map(([a, v]) => [normalizeAddress(a), v]));
  for (const [a, v] of allocations) {
    if (v < 0n) throw new RangeError('allocation must not be negative');
    const k = normalizeAddress(a);
    out.set(k, (out.get(k) ?? 0n) + v);
  }
  return out;
}
