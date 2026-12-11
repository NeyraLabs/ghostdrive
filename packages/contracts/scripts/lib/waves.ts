/**
 * Merkle tree for one CommunityWaves wave: leaf = keccak256(keccak256(abi.encode(wave, account, amount))), sorted-pair
 * hashing as OpenZeppelin's MerkleProof (the same pairing as miningClaims.ts).
 */
import { concat, encodeAbiParameters, getAddress, keccak256, zeroAddress, type Address, type Hex } from 'viem';

export const waveLeaf = (wave: bigint, account: string, amount: bigint): Hex =>
  keccak256(keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }, { type: 'uint256' }], [wave, getAddress(account), amount])));

const pair = (a: Hex, b: Hex): Hex => (a.toLowerCase() <= b.toLowerCase() ? keccak256(concat([a, b])) : keccak256(concat([b, a])));

export interface WaveTree {
  wave: bigint;
  root: Hex;
  total: bigint;
  maxAmount: bigint;
  amount(account: string): bigint;
  proof(account: string): Hex[];
}

export function buildWaveTree(wave: bigint, amounts: ReadonlyMap<string, bigint>): WaveTree {
  const rows = [...amounts].map(([a, v]) => [getAddress(a), v] as const).filter(([, v]) => v > 0n);
  if (rows.length === 0) throw new Error('a wave needs at least one claim');
  // A zero-address row can never be claimed (the token transfer to it reverts), yet its amount would
  // count in the wave total and against the lifetime cap for good; refuse it instead of publishing it.
  if (rows.some(([a]) => a === zeroAddress)) throw new Error('a wave cannot pay the zero address');
  if (new Set(rows.map(([a]) => a)).size !== rows.length) throw new Error('duplicate account');
  const leaves = rows.map(([a, v]) => ({ a, v, leaf: waveLeaf(wave, a, v) })).sort((x, y) => (x.leaf.toLowerCase() < y.leaf.toLowerCase() ? -1 : 1));
  const layers: Hex[][] = [leaves.map((l) => l.leaf)];
  while (layers[layers.length - 1]!.length > 1) {
    const prev = layers[layers.length - 1]!;
    const next: Hex[] = [];
    for (let i = 0; i < prev.length; i += 2) next.push(i + 1 < prev.length ? pair(prev[i]!, prev[i + 1]!) : prev[i]!);
    layers.push(next);
  }
  const index = new Map<Address, number>(leaves.map((l, i) => [l.a, i]));
  const amountOf = new Map<Address, bigint>(leaves.map((l) => [l.a, l.v]));
  return {
    wave,
    root: layers[layers.length - 1]![0]!,
    total: rows.reduce((s, [, v]) => s + v, 0n),
    maxAmount: rows.reduce((m, [, v]) => (v > m ? v : m), 0n),
    amount: (a) => amountOf.get(getAddress(a)) ?? 0n,
    proof(a) {
      let i = index.get(getAddress(a));
      if (i === undefined) throw new Error('account is not in this wave');
      const out: Hex[] = [];
      for (const layer of layers.slice(0, -1)) {
        const sib = i % 2 === 0 ? i + 1 : i - 1;
        if (sib < layer.length) out.push(layer[sib]!);
        i = Math.floor(i / 2);
      }
      return out;
    },
  };
}
