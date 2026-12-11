/**
 * Suite v4 config: config/v4.json (pools, liquidity, staking, growth gate, fee split) on top of the roles, timings,
 * governance and market of config/testnet.json (loaded by loadSuiteConfig). Hard checks: the pools sum to exactly
 * 100,000 pcm = 369,000,000e18 wei, the liquidity tranches sum to the liquidity pool, and the seven-pool allocation sums too.
 */
import { readFileSync } from 'node:fs';
import { keccak256, stringToHex, type Address } from 'viem';
import { loadSuiteConfig, PCM, splitByParts, stringify, SUPPLY, WEI, type SuiteConfig } from './config.ts';

export const POOL_KEYS_V4 = ['utilityMining', 'knowledgeMining', 'city', 'community', 'devInfra', 'treasury', 'liquidity', 'earlyContributors'] as const;
export type PoolKeyV4 = (typeof POOL_KEYS_V4)[number];

export interface V4File {
  supplyDrive: string;
  pools: Record<PoolKeyV4, number>;
  tablePools: Record<string, number | string>;
  liquidityTranchesPcm: number[];
  liquidityThresholds: Record<string, number[]>;
  liquiditySpacing: Record<string, number>;
  staking: {
    nodeBondDrive: string; evaluatorBondDrive: string; unstakeDelay: Record<string, number>;
    bounds: { minDelay: number; maxDelay: number; minBondDrive: string; maxBondDrive: string };
  };
  growthGate: { baselineBytes: Record<string, string> };
  feeSplitBps: { treasury: number; stakers: number; liquidity: number };
  utilitySplitBps: { storage: number; compute: number; retrieval: number; learning: number };
}

export interface SuiteConfigV4 {
  base: SuiteConfig;
  amounts: Record<PoolKeyV4, bigint>;
  earlyContributors: { beneficiary: Address; amount: bigint }[];
  tranches: [bigint, bigint, bigint, bigint];
  thresholds: [bigint, bigint, bigint, bigint];
  spacing: bigint;
  staking: { nodeBond: bigint; evaluatorBond: bigint; unstakeDelay: bigint; bounds: [bigint, bigint, bigint, bigint] };
  baselineBytes: bigint;
  feeSplit: [bigint, bigint, bigint];
  utilitySplitBps: V4File['utilitySplitBps'];
  hash: `0x${string}`;
}

const pcmToWei = (pcm: number | bigint): bigint => {
  const p = BigInt(pcm);
  if ((SUPPLY * p) % PCM !== 0n) throw new Error(`${p} pcm leaves dust`);
  return (SUPPLY * p) / PCM;
};

export function loadSuiteConfigV4(overrides: Parameters<typeof loadSuiteConfig>[0] & { v4?: V4File } = {}): SuiteConfigV4 {
  const base = loadSuiteConfig(overrides);
  const v4 = overrides.v4 ?? (JSON.parse(readFileSync(new URL('../../config/v4.json', import.meta.url), 'utf8')) as V4File);
  if (BigInt(v4.supplyDrive) * WEI !== SUPPLY) throw new Error('supply must be 369,000,000 DRIVE');
  let pcm = 0n;
  const amounts = {} as Record<PoolKeyV4, bigint>;
  for (const k of POOL_KEYS_V4) {
    const share = v4.pools[k];
    if (!share || share <= 0) throw new Error(`v4: pool ${k} must be positive`);
    amounts[k] = pcmToWei(share);
    pcm += BigInt(share);
  }
  if (Object.keys(v4.pools).some((k) => !(POOL_KEYS_V4 as readonly string[]).includes(k))) throw new Error('v4: unknown pool');
  if (pcm !== PCM) throw new Error(`v4: pools sum to ${pcm} pcm, not ${PCM}`);
  // The table is the seven-pool allocation cross-check, not just a sum: rows moved between pools, a
  // dropped row or an invented one still sum to 100,000 pcm while contradicting the pools actually
  // deployed. Treasury and development rows include their liquidity earmarks (tranches 0+1 and 2+3).
  const tableExpected: Record<string, number> = {
    'Proof-of-Utility mining': v4.pools.utilityMining,
    'Knowledge and AI training': v4.pools.knowledgeMining,
    'Application rewards': v4.pools.city,
    'Community activity': v4.pools.community,
    'Development and infrastructure': v4.pools.devInfra + (v4.liquidityTranchesPcm[2] ?? 0) + (v4.liquidityTranchesPcm[3] ?? 0),
    'DAO treasury': v4.pools.treasury + (v4.liquidityTranchesPcm[0] ?? 0) + (v4.liquidityTranchesPcm[1] ?? 0),
    'Early contributors': v4.pools.earlyContributors,
  };
  let table = 0n;
  for (const [k, v] of Object.entries(v4.tablePools)) {
    if (k.startsWith('$')) continue;
    if (!(k in tableExpected)) throw new Error(`v4: unknown table pool "${k}"`);
    if (BigInt(v) !== BigInt(tableExpected[k]!))
      throw new Error(`v4: table pool "${k}" is ${v} pcm, not the ${tableExpected[k]} pcm the pools allocate`);
    table += BigInt(v);
  }
  for (const k of Object.keys(tableExpected))
    if (!(k in v4.tablePools)) throw new Error(`v4: table pool "${k}" is missing`);
  if (table !== PCM) throw new Error(`v4: the allocation sums to ${table} pcm`);
  const tranches = v4.liquidityTranchesPcm.map(pcmToWei);
  if (tranches.length !== 4 || tranches.reduce((a, b) => a + b, 0n) !== amounts.liquidity) throw new Error('v4: tranches must sum to the liquidity pool');
  const timing = base.timingProfile;
  const thr = v4.liquidityThresholds[timing]; const spacing = v4.liquiditySpacing[timing];
  const delay = v4.staking.unstakeDelay[timing]; const baseline = v4.growthGate.baselineBytes[timing];
  if (!thr || thr.length !== 4 || spacing === undefined || delay === undefined || baseline === undefined) throw new Error(`v4: no ${timing} values`);
  const fs = v4.feeSplitBps;
  if (fs.treasury + fs.stakers + fs.liquidity !== 10_000) throw new Error('v4: fee split must sum to 10,000 bps');
  const us = v4.utilitySplitBps;
  if (us.storage + us.compute + us.retrieval + us.learning !== 10_000) throw new Error('v4: utility split must sum to 10,000 bps');
  const b = v4.staking.bounds;
  const ecAmounts = splitByParts(amounts.earlyContributors, base.earlyContributors.map((r) => r.amount));
  const earlyContributors = base.earlyContributors.map((r, i) => ({ beneficiary: r.beneficiary, amount: ecAmounts[i]! }));
  const cfg: Omit<SuiteConfigV4, 'hash'> = {
    base,
    amounts,
    earlyContributors,
    tranches: tranches as [bigint, bigint, bigint, bigint],
    thresholds: thr.map(BigInt) as [bigint, bigint, bigint, bigint],
    spacing: BigInt(spacing),
    staking: {
      nodeBond: BigInt(v4.staking.nodeBondDrive) * WEI,
      evaluatorBond: BigInt(v4.staking.evaluatorBondDrive) * WEI,
      unstakeDelay: BigInt(delay),
      bounds: [BigInt(b.minDelay), BigInt(b.maxDelay), BigInt(b.minBondDrive) * WEI, BigInt(b.maxBondDrive) * WEI],
    },
    baselineBytes: BigInt(baseline),
    feeSplit: [BigInt(fs.treasury), BigInt(fs.stakers), BigInt(fs.liquidity)],
    utilitySplitBps: us,
  };
  return { ...cfg, hash: keccak256(stringToHex(stringify({ ...cfg, base: base.hash }))) };
}

/** Genesis rows in table order; the early-contributor row split into one row per wallet. */
export function genesisRowsV4(cfg: SuiteConfigV4): { key: string; label: `0x${string}`; amount: bigint }[] {
  const rows: { key: string; amount: bigint }[] = [
    ...(['utilityMining', 'knowledgeMining', 'city', 'community', 'devInfra', 'treasury', 'liquidity'] as const).map((k) => ({ key: k, amount: cfg.amounts[k] })),
    ...cfg.earlyContributors.map((r, i) => ({ key: `vesting${i}`, amount: r.amount })),
  ];
  const sum = rows.reduce((s, r) => s + r.amount, 0n);
  if (sum !== SUPPLY) throw new Error(`v4 genesis rows sum to ${sum}, not the supply`);
  return rows.map((r) => ({ ...r, label: stringToHex(r.key, { size: 32 }) }));
}
