/**
 * Filecoin Onchain Cloud as the broker's cold tier (storageBroker.ts ColdStore), through the Synapse SDK: each
 * segment becomes one piece on two providers (Filecoin Warm Storage Service, PDP proofs every day), paid in USDFC
 * from the broker's wallet. Measured on the Calibration testnet: a 16 MiB segment took 148 s to reach both copies;
 * one 256 KiB block read back by HTTP Range in about 0.4 s.
 *
 * Copies go to two different operators: the SDK alone chose ezpdpz-calib and ezpdpz-calib2, one company's two
 * machines. Providers are grouped by the registrable domain of their service URL (a stand-in for the operator,
 * like docs/PINNING.md cohorts) and the pair is chosen once and kept in <state>, so every segment lands in the same
 * two data sets: a data set costs $0.12 a month in proving and $0.025 to create, so a new pair per segment would
 * cost more than the storage.
 *
 * The broker's key comes from the environment (GHOSTDRIVE_FILECOIN_KEY), never from a file in the repo.
 */

import { readFile, writeFile } from 'node:fs/promises';
import type { ColdCopy, ColdStore } from './storageBroker.js';

type Hex = `0x${string}`;

export interface FilecoinColdOptions {
  readonly key: Hex;
  readonly network: 'calibration' | 'mainnet';
  /** JSON file that remembers the chosen provider pair. */
  readonly stateFile: string;
  readonly copies?: number;
  readonly log?: (line: string) => void;
}

/** "calib2.ezpdpz.net" → "ezpdpz.net": the operator, as far as a URL can tell. */
export function operatorOf(serviceUrl: string): string {
  try {
    const host = new URL(serviceUrl).hostname.toLowerCase();
    return host.split('.').slice(-2).join('.');
  } catch { return serviceUrl; }
}

interface ProviderView { readonly id: bigint; readonly name: string; readonly serviceURL: string; readonly maxPieceSize: bigint }

/**
 * Which providers keep failing. Three failed uploads in a row leave a provider out for a day, so the pair is chosen
 * again without it (the pair used to be chosen once and kept a failing provider). Kept in the state
 * file so a restart remembers it.
 */
export class ProviderHealth {
  static readonly LIMIT = 3;
  static readonly OUT_MS = 24 * 3_600_000;
  private readonly streak = new Map<string, number>();
  private readonly until = new Map<string, number>();

  /** Counts a failure; true when this one leaves the provider out. */
  failed(id: bigint, now: number): boolean {
    const n = (this.streak.get(String(id)) ?? 0) + 1;
    this.streak.set(String(id), n);
    if (n < ProviderHealth.LIMIT) return false;
    this.streak.delete(String(id));
    this.until.set(String(id), now + ProviderHealth.OUT_MS);
    return true;
  }

  ok(id: bigint): void { this.streak.delete(String(id)); }

  excluded(now: number): Set<bigint> {
    const out = new Set<bigint>();
    for (const [id, t] of this.until) if (t > now) out.add(BigInt(id));
    return out;
  }

  toJSON(): { out: Record<string, number> } { return { out: Object.fromEntries(this.until) }; }

  static from(j: unknown): ProviderHealth {
    const h = new ProviderHealth();
    const out = (j as { out?: Record<string, unknown> } | null)?.out ?? {};
    for (const [id, t] of Object.entries(out)) if (/^\d+$/.test(id) && typeof t === 'number') h.until.set(id, t);
    return h;
  }
}

/** `copies` providers taking pieces of `size`, at most one per operator, the SDK's preferred one first, none left out. */
export function choosePair(providers: readonly ProviderView[], preferred: readonly bigint[], size: number, copies = 2, excluded: ReadonlySet<bigint> = new Set()): bigint[] {
  const fits = providers.filter((p) => p.maxPieceSize >= BigInt(size) && !excluded.has(p.id));
  const order = [...preferred.map((id) => fits.find((p) => p.id === id)).filter((p): p is ProviderView => !!p), ...fits];
  const out: ProviderView[] = [];
  for (const p of order) {
    if (out.some((q) => q.id === p.id || operatorOf(q.serviceURL) === operatorOf(p.serviceURL))) continue;
    out.push(p);
    if (out.length === copies) break;
  }
  if (out.length < copies) throw new Error(`only ${out.length} distinct operators take pieces of ${size} bytes`);
  return out.map((p) => p.id);
}

/** Whether a remembered pair still fits a segment of `size`: every provider
 * is still active, still takes a piece that large, and the pair still spans
 * `copies` distinct operators outside the health exclusions. A null list
 * means the active providers could not be read: keep the pair rather than
 * fail the write on the lookup. */
export function pairFits(
  providers: readonly ProviderView[] | null,
  pair: readonly bigint[],
  size: number,
  copies = 2,
  excluded: ReadonlySet<bigint> = new Set(),
): boolean {
  if (!providers) return true;
  if (pair.length !== copies || new Set(pair).size !== pair.length) return false;
  const byId = new Map(providers.map((p) => [p.id, p]));
  const operators = new Set<string>();
  for (const id of pair) {
    const provider = byId.get(id);
    if (!provider || excluded.has(id) || provider.maxPieceSize < BigInt(size)) return false;
    const operator = operatorOf(provider.serviceURL);
    if (operators.has(operator)) return false;
    operators.add(operator);
  }
  return true;
}

export async function filecoinCold(o: FilecoinColdOptions): Promise<ColdStore> {
  const [{ Synapse }, chains, { privateKeyToAccount }] = await Promise.all([
    import('@filoz/synapse-sdk'), import('@filoz/synapse-core/chains'), import('viem/accounts'),
  ]);
  const chain = o.network === 'mainnet' ? chains.mainnet : chains.calibration;
  const synapse = Synapse.create({ account: privateKeyToAccount(o.key), chain, source: 'ghostdrive-broker' });
  const copies = o.copies ?? 2;

  let pair: bigint[] | null = null;
  let health = new ProviderHealth();
  try {
    const state = JSON.parse(await readFile(o.stateFile, 'utf8')) as { providerIds: string[]; health?: unknown };
    pair = state.providerIds.map(BigInt);
    health = ProviderHealth.from(state.health);
  } catch { /* first segment */ }
  const saveState = (): Promise<void> => writeFile(o.stateFile, JSON.stringify({ providerIds: (pair ?? []).map(String), health: health.toJSON(), at: new Date().toISOString() }) + '\n', { mode: 0o600 });

  async function contextsFor(size: number) {
    // a provider left out since the pair was chosen: choose again
    if (pair && pair.some((id) => health.excluded(Date.now()).has(id))) pair = null;
    if (pair) {
      // The pair was chosen for an earlier segment: this one may be larger
      // than a provider takes, or a provider may have left the active list
      // since. Revalidate before reusing it; pairFits keeps it when the
      // active list cannot be read.
      const active = await synapse.providers.getAllActiveProviders().catch(() => null);
      const views = active?.map((p) => ({ id: p.id, name: p.name, serviceURL: p.pdp.serviceURL, maxPieceSize: p.pdp.maxPieceSizeInBytes })) ?? null;
      if (!pairFits(views, pair, size, copies, health.excluded(Date.now()))) pair = null;
    }
    if (!pair) {
      const preferred = (await synapse.storage.createContexts({ copies })).map((c) => c.provider.id);
      const all = await synapse.providers.getAllActiveProviders();
      const views: ProviderView[] = all.map((p) => ({ id: p.id, name: p.name, serviceURL: p.pdp.serviceURL, maxPieceSize: p.pdp.maxPieceSizeInBytes }));
      pair = choosePair(views, preferred, size, copies, health.excluded(Date.now()));
      await saveState();
      o.log?.(`filecoin: copies go to providers ${pair.join(' and ')} (${views.filter((v) => pair!.includes(v.id)).map((v) => `${v.name} at ${operatorOf(v.serviceURL)}`).join(', ')})`);
    }
    return synapse.storage.createContexts({ providerIds: pair });
  }

  return {
    async put(segment: Uint8Array) {
      const contexts = await contextsFor(segment.length);
      const prep = await synapse.storage.prepare({ context: contexts, pieceSizes: [BigInt(segment.length)] });
      if (prep.transaction) {
        const r = await prep.transaction.execute();
        o.log?.(`filecoin: deposited ${String(prep.transaction.depositAmount)} USDFC base units (${r.hash})`);
      }
      const up = await synapse.storage.upload(segment, { contexts });
      for (const c of up.copies) health.ok(BigInt(c.providerId));
      let leftOut = false;
      for (const f of up.failedAttempts) if (health.failed(BigInt(f.providerId), Date.now())) { leftOut = true; o.log?.(`filecoin: provider ${String(f.providerId)} failed ${ProviderHealth.LIMIT} times in a row; left out for a day`); }
      if (leftOut) { pair = null; await saveState(); }
      if (!up.complete) {
        throw new Error(`only ${up.copies.length} of ${copies} copies committed: ${up.failedAttempts.map((f) => `provider ${String(f.providerId)}: ${f.error}`).join('; ')}`);
      }
      const placed: ColdCopy[] = up.copies.map((c) => ({ providerId: String(c.providerId), dataSetId: String(c.dataSetId), pieceId: String(c.pieceId), url: c.retrievalUrl }));
      return { pieceCid: String(up.pieceCid), copies: placed };
    },
    async read(url: string, start: number, end: number) {
      const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, signal: AbortSignal.timeout(30_000) });
      if (res.status === 206) return new Uint8Array(await res.arrayBuffer());
      if (res.status === 200) return new Uint8Array(await res.arrayBuffer()).slice(start, end + 1);
      throw new Error(`provider answered ${res.status}`);
    },
  };
}
