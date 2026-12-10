/**
 * Erasure coding for storage deals: systematic Reed-Solomon over GF(2^8) with a Cauchy parity matrix.
 *
 *   stripe     k data shards (the deal's ciphertext blocks, zero-padded to the stripe's longest block)
 *              + m parity shards. Any k of the k + m shards rebuild the rest (the code is MDS).
 *   placement  shard i of every stripe goes to provider i, so losing any m providers loses no data.
 *   cost       RS(10,4) stores 1.4× the data and survives 4 lost providers; 3-way replication stores 3× and
 *              survives 2. Parity of ciphertext is itself ciphertext: providers still learn nothing.
 *
 * Field: GF(2^8) with the polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d). Parity row r, column c is
 * 1 / (x_r + y_c) with x_r = k + r and y_c = c, all distinct, so every square submatrix of the Cauchy part is
 * invertible and every k×k submatrix of [I; C] is too. Not cryptography: integrity comes from the CIDs, which every
 * rebuilt block is checked against.
 */

import { cidOf } from './cid.js';
import { BlockVerificationError, type Blockstore } from './blockstore.js';

export const MAX_SHARDS = 256;

// ───────────────────────────── GF(2^8) ─────────────────────────────

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]!;
}

function mul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a]! + LOG[b]!]!;
}

function inv(a: number): number {
  if (a === 0) throw new RangeError('GF(256): zero has no inverse');
  return EXP[255 - LOG[a]!]!;
}

/** MUL[c] is the full multiplication table row for coefficient c (64 KiB in total, built once). */
const MUL: Uint8Array[] = Array.from({ length: 256 }, (_, c) => Uint8Array.from({ length: 256 }, (_, x) => mul(c, x)));

/** out ^= coef · src, byte-wise over GF(256). One table lookup per byte. */
function mulAddInto(out: Uint8Array, src: Uint8Array, coef: number): void {
  if (coef === 0) return;
  const n = src.length;
  if (coef === 1) { for (let i = 0; i < n; i++) out[i] = out[i]! ^ src[i]!; return; }
  const t = MUL[coef]!;
  for (let i = 0; i < n; i++) out[i] = out[i]! ^ t[src[i]!]!;
}

// ───────────────────────────── code ─────────────────────────────

function checkParams(k: number, m: number): void {
  if (!Number.isInteger(k) || !Number.isInteger(m) || k < 1 || m < 0 || k + m > MAX_SHARDS) {
    throw new RangeError(`invalid erasure code (k=${k}, m=${m}); need k ≥ 1, m ≥ 0, k + m ≤ ${MAX_SHARDS}`);
  }
}

/** Row `row` of the (k+m)×k generator [I; C]. */
function generatorRow(row: number, k: number): Uint8Array {
  const out = new Uint8Array(k);
  if (row < k) { out[row] = 1; return out; }
  const x = row; // x_r = k + r, and row = k + r
  for (let c = 0; c < k; c++) out[c] = inv(x ^ c);
  return out;
}

/** Inverts a k×k matrix over GF(256) (Gauss-Jordan). Throws if singular. */
function invertMatrix(rows: Uint8Array[]): Uint8Array[] {
  const n = rows.length;
  const a = rows.map((r) => Uint8Array.from(r));
  const b = Array.from({ length: n }, (_, i) => { const r = new Uint8Array(n); r[i] = 1; return r; });
  for (let col = 0; col < n; col++) {
    let pivot = col;
    while (pivot < n && a[pivot]![col] === 0) pivot++;
    if (pivot === n) throw new Error('erasure: singular matrix');
    [a[col], a[pivot]] = [a[pivot]!, a[col]!];
    [b[col], b[pivot]] = [b[pivot]!, b[col]!];
    const f = inv(a[col]![col]!);
    for (let j = 0; j < n; j++) { a[col]![j] = mul(a[col]![j]!, f); b[col]![j] = mul(b[col]![j]!, f); }
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const g = a[r]![col]!;
      if (g === 0) continue;
      for (let j = 0; j < n; j++) { a[r]![j]! ^= mul(g, a[col]![j]!); b[r]![j]! ^= mul(g, b[col]![j]!); }
    }
  }
  return b;
}

/** Computes m parity shards for k equal-length data shards. */
export function encodeParity(data: readonly Uint8Array[], m: number): Uint8Array[] {
  const k = data.length;
  checkParams(k, m);
  const len = data[0]!.length;
  if (data.some((d) => d.length !== len)) throw new RangeError('erasure: data shards must have equal length');
  const parity: Uint8Array[] = [];
  for (let r = 0; r < m; r++) {
    const row = generatorRow(k + r, k);
    const out = new Uint8Array(len);
    for (let c = 0; c < k; c++) mulAddInto(out, data[c]!, row[c]!);
    parity.push(out);
  }
  return parity;
}

/**
 * Rebuilds every shard of a stripe from any k present ones. `shards` has k + m entries in placement order
 * (data first, then parity); missing ones are undefined. Returns all k + m shards.
 */
export function reconstructShards(shards: readonly (Uint8Array | undefined)[], k: number): Uint8Array[] {
  const n = shards.length;
  const m = n - k;
  checkParams(k, m);
  const present = shards.flatMap((s, i) => (s ? [i] : []));
  if (present.length < k) throw new Error(`erasure: need ${k} shards, have ${present.length}`);
  const len = shards[present[0]!]!.length;
  if (present.some((i) => shards[i]!.length !== len)) throw new RangeError('erasure: shards must have equal length');
  if (shards.every((s) => s)) return shards.map((s) => s!);

  const use = present.slice(0, k);
  const decode = invertMatrix(use.map((i) => generatorRow(i, k)));
  const data: Uint8Array[] = [];
  for (let c = 0; c < k; c++) {
    if (shards[c]) { data.push(shards[c]!); continue; }
    const out = new Uint8Array(len);
    for (let j = 0; j < k; j++) mulAddInto(out, shards[use[j]!]!, decode[c]![j]!);
    data.push(out);
  }
  // Recompute only the parity rows that are missing.
  const out = [...data];
  for (let r = 0; r < m; r++) {
    const have = shards[k + r];
    if (have) { out.push(have); continue; }
    const row = generatorRow(k + r, k);
    const p = new Uint8Array(len);
    for (let c = 0; c < k; c++) mulAddInto(p, data[c]!, row[c]!);
    out.push(p);
  }
  return out;
}

// ───────────────────────────── stripes over blocks ─────────────────────────────

/** Public description of one stripe: enough for any holder of the CIDs to rebuild a lost block. */
export interface Stripe {
  /** CIDs of the k data blocks, in order. */
  readonly data: readonly string[];
  /** Byte length of each data block (shards are zero-padded to the longest). */
  readonly sizes: readonly number[];
  /** CIDs of the m parity shards. */
  readonly parity: readonly string[];
}

export interface ErasureLayout {
  readonly v: 1;
  readonly k: number;
  readonly m: number;
  readonly stripes: readonly Stripe[];
}

export interface ErasurePlan {
  readonly layout: ErasureLayout;
  /** Parity blocks to store (CID → bytes). */
  readonly parityBlocks: ReadonlyMap<string, Uint8Array>;
  /** For provider i (0 … k+m-1): the CIDs it must hold, shard i of every stripe. */
  readonly placement: readonly (readonly string[])[];
}

/**
 * Splits `blocks` (ciphertext, in order) into stripes of k, computes parity, and assigns shard i of each stripe to
 * provider i. A last, short stripe is padded with empty data shards that are neither stored nor placed.
 */
export async function planErasure(blocks: readonly Uint8Array[], k: number, m: number): Promise<ErasurePlan> {
  checkParams(k, m);
  if (blocks.length === 0) throw new RangeError('erasure: nothing to encode');
  const cids = await Promise.all(blocks.map((b) => cidOf(b)));
  const stripes: Stripe[] = [];
  const parityBlocks = new Map<string, Uint8Array>();
  const placement: string[][] = Array.from({ length: k + m }, () => []);
  for (let s = 0; s < blocks.length; s += k) {
    const group = blocks.slice(s, s + k);
    const len = Math.max(...group.map((b) => b.length));
    const shards = Array.from({ length: k }, (_, i) => {
      const out = new Uint8Array(len);
      const block = group[i];
      if (block) out.set(block);
      return out;
    });
    const parity = encodeParity(shards, m);
    const parityCids = await Promise.all(parity.map((p) => cidOf(p)));
    parity.forEach((p, i) => parityBlocks.set(parityCids[i]!, p));
    const dataCids = cids.slice(s, s + k);
    stripes.push({ data: dataCids, sizes: group.map((b) => b.length), parity: parityCids });
    dataCids.forEach((cid, i) => placement[i]!.push(cid));
    parityCids.forEach((cid, i) => placement[k + i]!.push(cid));
  }
  return { layout: { v: 1, k, m, stripes }, parityBlocks, placement };
}

/**
 * Rebuilds the data blocks of one stripe from whatever shards `fetch` can still get (any k suffice) and returns
 * the blocks whose CIDs check out, keyed by CID. `fetch` returns undefined for a lost shard. Every shard is asked
 * for at once and the first k that verify win: a slow or dead holder never holds the rebuild back (the rest are
 * left to finish or fail on their own).
 */
export async function repairStripe(
  stripe: Stripe, k: number, fetch: (cid: string) => Promise<Uint8Array | undefined>,
): Promise<Map<string, Uint8Array>> {
  const m = stripe.parity.length;
  checkParams(k, m);
  const len = Math.max(...stripe.sizes);
  const pad = (b: Uint8Array) => { if (b.length === len) return b; const out = new Uint8Array(len); out.set(b); return out; };
  const padding: null[] = Array.from({ length: k - stripe.data.length }, () => null);
  const ids: (string | null)[] = [...stripe.data, ...padding, ...stripe.parity];
  const shards: (Uint8Array | undefined)[] = ids.map((cid) => (cid === null ? new Uint8Array(len) : undefined)); // padding: all zero
  let have = shards.filter(Boolean).length;
  await new Promise<void>((resolve) => {
    let pending = ids.filter((cid) => cid !== null).length;
    if (have >= k || pending === 0) { resolve(); return; }
    ids.forEach((cid, i) => {
      if (cid === null) return;
      void (async () => {
        try {
          const b = await fetch(cid);
          if (b && b.length <= len && (await cidOf(b)) === cid && have < k) { shards[i] = pad(b); have += 1; }
        } catch { /* a lost shard */ }
        pending -= 1;
        if (have >= k || pending === 0) resolve();
      })();
    });
  });
  const full = reconstructShards(shards, k);
  const out = new Map<string, Uint8Array>();
  for (let i = 0; i < stripe.data.length; i++) {
    const block = full[i]!.subarray(0, stripe.sizes[i]);
    const cid = stripe.data[i]!;
    if ((await cidOf(block)) === cid) out.set(cid, Uint8Array.from(block));
  }
  for (let r = 0; r < m; r++) {
    const p = full[k + r]!;
    if ((await cidOf(p)) === stripe.parity[r]) out.set(stripe.parity[r]!, p);
  }
  return out;
}

/** The CIDs provider `index` holds under `layout`, in commitment order: shard `index` of every stripe. */
export function shardBlocks(layout: ErasureLayout, index: number): string[] {
  const { k, m } = layout;
  if (!Number.isInteger(index) || index < 0 || index >= k + m) throw new RangeError(`shard index must be in [0, ${k + m - 1}]`);
  return layout.stripes.flatMap((s) => {
    const cid = index < k ? s.data[index] : s.parity[index - k];
    return cid ? [cid] : [];
  });
}

/**
 * A block store that rebuilds lost blocks from their stripe. Reads go to `inner` first; when a block of a known
 * stripe is missing (a provider went away), the other shards are fetched through `inner` (local, then the swarm),
 * the stripe is decoded, every rebuilt block is checked against its CID, and the result is written back to `inner`.
 */
export class ErasureBlockstore implements Blockstore {
  private readonly stripeOf = new Map<string, { stripe: Stripe; k: number }>();
  private readonly inflight = new Map<Stripe, Promise<Map<string, Uint8Array>>>();
  repaired = 0;

  constructor(private readonly inner: Blockstore, layouts: readonly ErasureLayout[] = []) {
    for (const l of layouts) this.addLayout(l);
  }

  addLayout(layout: ErasureLayout): void {
    if (layout.v !== 1) throw new RangeError(`unsupported erasure layout v${String(layout.v)}`);
    checkParams(layout.k, layout.m);
    for (const stripe of layout.stripes) {
      for (const cid of [...stripe.data, ...stripe.parity]) this.stripeOf.set(cid, { stripe, k: layout.k });
    }
  }

  async get(cid: string): Promise<Uint8Array | undefined> {
    let hit: Uint8Array | undefined;
    try {
      hit = await this.inner.get(cid);
    } catch (e) {
      // A verifying inner store quarantines a corrupt copy and throws; that is a miss, not a failure —
      // the stripe can rebuild the block. Anything else is the inner store's own error: propagate it.
      if (!(e instanceof BlockVerificationError)) throw e;
    }
    if (hit && (await cidOf(hit)) === cid) return hit;
    if (hit) await this.inner.delete(cid).catch(() => undefined); // corrupt copy: set it aside so repair writes back
    const entry = this.stripeOf.get(cid);
    if (!entry) return undefined;
    const key = entry.stripe; // per-stripe identity: stripes sharing a first data CID must not join one job
    let job = this.inflight.get(key);
    if (!job) {
      job = (async () => {
        const rebuilt = await repairStripe(entry.stripe, entry.k, (c) => this.inner.get(c));
        for (const [c, bytes] of rebuilt) {
          if (!(await this.inner.has(c))) { await this.inner.put(c, bytes); this.repaired += 1; }
        }
        return rebuilt;
      })().finally(() => this.inflight.delete(key));
      this.inflight.set(key, job);
    }
    try {
      return (await job).get(cid);
    } catch {
      return undefined; // fewer than k shards reachable: the block is lost for now
    }
  }

  put(cid: string, bytes: Uint8Array): Promise<void> { return this.inner.put(cid, bytes); }
  has(cid: string): Promise<boolean> { return this.inner.has(cid); }
  delete(cid: string): Promise<void> { return this.inner.delete(cid); }
  keys(): AsyncIterable<string> { return this.inner.keys(); }
}
