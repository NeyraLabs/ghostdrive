/**
 * Suite v5 config: config/v5.json (90% mined over 369 years, 1% float in a Uniswap pool, DAO 3.69%, community 2.69% + faucet 1%,
 * development 0.81%, early contributors 0.81%) on top of the roles, timings,
 * governance and market of config/testnet.json (loadSuiteConfig). Hard checks: the pools sum to exactly 100,000 pcm =
 * 369,000,000e18 wei with no dust, the faucet drip divides its pool, the vanity pattern is hex, the Safe threshold fits.
 */
import { readFileSync } from 'node:fs';
import { getAddress, keccak256, parseEther, stringToHex, type Address } from 'viem';
import { loadSuiteConfig, PCM, splitByParts, stringify, SUPPLY, WEI, type SuiteConfig } from './config.ts';

export const POOL_KEYS_V5 = ['utilityMining', 'knowledgeMining', 'community', 'faucet', 'liquidity', 'treasury', 'devInfra', 'earlyContributors'] as const;
export type PoolKeyV5 = (typeof POOL_KEYS_V5)[number];

export interface V5File {
  supplyDrive: string;
  pools: Record<PoolKeyV5, number>;
  faucet: { dripDrive: string; intervalSeconds: number };
  pool: { factory: string; positionManager: string; weth: string; fee: number; tickSpacing: number; priceUsd: string; ethUsd: string; tickUpper: number; quoteDecimals?: number; quoteSymbol?: string };
  /** v6: the staking contract (default StakingVault) and the Governor's proposal threshold (default config/testnet.json). */
  stakingContract?: 'StakingVault' | 'LockStaking';
  governance?: { proposalThresholdDrive: string };
  profile?: string;
  vanity: { prefix: string; suffix: string };
  createX: string;
  safe: { singletonL2: string; proxyFactory: string; fallbackHandler: string; multiSendCallOnly: string; threshold: number };
  staking: {
    nodeBondDrive: string; evaluatorBondDrive: string; unstakeDelay: Record<string, number>;
    bounds: { minDelay: number; maxDelay: number; minBondDrive: string; maxBondDrive: string };
  };
  growthGate: { baselineBytes: Record<string, string> };
  feeSplitBps: { treasury: number; stakers: number; liquidity: number };
  utilitySplitBps: { storage: number; compute: number; retrieval: number; learning: number };
}

export interface SuiteConfigV5 {
  base: SuiteConfig;
  amounts: Record<PoolKeyV5, bigint>;
  earlyContributors: { beneficiary: Address; amount: bigint }[];
  faucet: { drip: bigint; interval: number };
  pool: { factory: Address; positionManager: Address; weth: Address; fee: number; tickSpacing: number; priceUsd: string; ethUsd: string; tickUpper: number; quoteDecimals: number; quoteSymbol: string };
  stakingContract: 'StakingVault' | 'LockStaking';
  proposalThreshold: bigint;
  profile: string;
  vanity: { prefix: string; suffix: string };
  createX: Address;
  safe: { singletonL2: Address; proxyFactory: Address; fallbackHandler: Address; multiSendCallOnly: Address; threshold: number };
  staking: { nodeBond: bigint; evaluatorBond: bigint; unstakeDelay: bigint; bounds: [bigint, bigint, bigint, bigint] };
  baselineBytes: bigint;
  feeSplit: [bigint, bigint, bigint];
  utilitySplitBps: V5File['utilitySplitBps'];
  hash: `0x${string}`;
}

/** A typo'd or invented key is refused by name instead of silently ignored: the hash would not reflect it either. */
const refuseUnknownKeys = (where: string, obj: unknown, known: readonly string[]): void => {
  if (!obj || typeof obj !== 'object') return;
  for (const k of Object.keys(obj)) if (k !== '$comment' && !known.includes(k)) throw new Error(`${where}: unknown config key "${k}"`);
};

const pcmToWei = (pcm: number | bigint): bigint => {
  const p = BigInt(pcm);
  if ((SUPPLY * p) % PCM !== 0n) throw new Error(`${p} pcm leaves dust`);
  return (SUPPLY * p) / PCM;
};

export function loadSuiteConfigV5(overrides: Parameters<typeof loadSuiteConfig>[0] & { v5?: V5File } = {}): SuiteConfigV5 {
  const loaded = loadSuiteConfig(overrides);
  const v5 = overrides.v5 ?? (JSON.parse(readFileSync(new URL('../../config/v5.json', import.meta.url), 'utf8')) as V5File);
  refuseUnknownKeys('v5 faucet', v5.faucet, ['dripDrive', 'intervalSeconds']);
  refuseUnknownKeys('v5 pool', v5.pool, ['factory', 'positionManager', 'weth', 'fee', 'tickSpacing', 'priceUsd', 'ethUsd', 'tickUpper', 'quoteDecimals', 'quoteSymbol']);
  if (v5.governance) refuseUnknownKeys('v5 governance', v5.governance, ['proposalThresholdDrive']);
  refuseUnknownKeys('v5 vanity', v5.vanity, ['prefix', 'suffix']);
  refuseUnknownKeys('v5 safe', v5.safe, ['singletonL2', 'proxyFactory', 'fallbackHandler', 'multiSendCallOnly', 'threshold']);
  refuseUnknownKeys('v5 staking', v5.staking, ['nodeBondDrive', 'evaluatorBondDrive', 'unstakeDelay', 'bounds']);
  refuseUnknownKeys('v5 staking bounds', v5.staking?.bounds, ['minDelay', 'maxDelay', 'minBondDrive', 'maxBondDrive']);
  refuseUnknownKeys('v5 growthGate', v5.growthGate, ['baselineBytes']);
  refuseUnknownKeys('v5 feeSplitBps', v5.feeSplitBps, ['treasury', 'stakers', 'liquidity']);
  refuseUnknownKeys('v5 utilitySplitBps', v5.utilitySplitBps, ['storage', 'compute', 'retrieval', 'learning']);
  const proposalThreshold = v5.governance ? parseEther(v5.governance.proposalThresholdDrive) : loaded.proposalThreshold;
  if (proposalThreshold <= 0n) throw new Error('v5: the proposal threshold must be positive');
  const base = { ...loaded, proposalThreshold };
  if (BigInt(v5.supplyDrive) * WEI !== SUPPLY) throw new Error('supply must be 369,000,000 DRIVE');
  if (Object.keys(v5.pools).some((k) => !(POOL_KEYS_V5 as readonly string[]).includes(k))) throw new Error('v5: unknown pool');
  let pcm = 0n;
  const amounts = {} as Record<PoolKeyV5, bigint>;
  for (const k of POOL_KEYS_V5) {
    const share = v5.pools[k];
    if (!share || share <= 0) throw new Error(`v5: pool ${k} must be positive`);
    amounts[k] = pcmToWei(share);
    pcm += BigInt(share);
  }
  if (pcm !== PCM) throw new Error(`v5: pools sum to ${pcm} pcm, not ${PCM}`);
  const drip = parseEther(v5.faucet.dripDrive);
  if (drip <= 0n || amounts.faucet % drip !== 0n) throw new Error('v5: the faucet drip must divide the faucet pool');
  if (!(v5.faucet.intervalSeconds > 0)) throw new Error('v5: faucet interval must be positive');
  const vanity = { prefix: v5.vanity.prefix, suffix: v5.vanity.suffix };
  for (const [k, v] of Object.entries(vanity)) if (typeof v !== 'string' || !/^[0-9a-f]{0,8}$/.test(v)) throw new Error(`v5: vanity ${k} must be lower-case hex`);
  // the Safe's owners are named when it is created (scripts/create-safe-v5.ts), which checks the threshold against them
  if (!Number.isInteger(v5.safe.threshold) || v5.safe.threshold < 2) throw new Error('v5: Safe threshold must be at least 2');
  const timing = base.timingProfile;
  const delay = v5.staking.unstakeDelay[timing]; const baseline = v5.growthGate.baselineBytes[timing];
  if (delay === undefined || baseline === undefined) throw new Error(`v5: no ${timing} values`);
  const fs = v5.feeSplitBps;
  if (fs.treasury + fs.stakers + fs.liquidity !== 10_000) throw new Error('v5: fee split must sum to 10,000 bps');
  const us = v5.utilitySplitBps;
  if (us.storage + us.compute + us.retrieval + us.learning !== 10_000) throw new Error('v5: utility split must sum to 10,000 bps');
  if (v5.pool.tickUpper % v5.pool.tickSpacing !== 0) throw new Error('v5: tickUpper must be a multiple of the tick spacing');
  const b = v5.staking.bounds;
  const ecAmounts = splitByParts(amounts.earlyContributors, base.earlyContributors.map((r) => r.amount));
  const earlyContributors = base.earlyContributors.map((r, i) => ({ beneficiary: r.beneficiary, amount: ecAmounts[i]! }));
  const cfg: Omit<SuiteConfigV5, 'hash'> = {
    base,
    amounts,
    earlyContributors,
    faucet: { drip, interval: v5.faucet.intervalSeconds },
    pool: {
      ...v5.pool, factory: getAddress(v5.pool.factory), positionManager: getAddress(v5.pool.positionManager), weth: getAddress(v5.pool.weth),
      quoteDecimals: v5.pool.quoteDecimals ?? 18, quoteSymbol: v5.pool.quoteSymbol ?? 'WETH',
    },
    stakingContract: v5.stakingContract ?? 'StakingVault',
    proposalThreshold,
    profile: v5.profile ?? 'v5',
    vanity,
    createX: getAddress(v5.createX),
    safe: {
      singletonL2: getAddress(v5.safe.singletonL2), proxyFactory: getAddress(v5.safe.proxyFactory),
      fallbackHandler: getAddress(v5.safe.fallbackHandler), multiSendCallOnly: getAddress(v5.safe.multiSendCallOnly), threshold: v5.safe.threshold,
    },
    staking: {
      nodeBond: BigInt(v5.staking.nodeBondDrive) * WEI,
      evaluatorBond: BigInt(v5.staking.evaluatorBondDrive) * WEI,
      unstakeDelay: BigInt(delay),
      bounds: [BigInt(b.minDelay), BigInt(b.maxDelay), BigInt(b.minBondDrive) * WEI, BigInt(b.maxBondDrive) * WEI],
    },
    baselineBytes: BigInt(baseline),
    feeSplit: [BigInt(fs.treasury), BigInt(fs.stakers), BigInt(fs.liquidity)],
    utilitySplitBps: us,
  };
  // v5 records keep their hash: the v6 fields enter it only when a file sets them
  const { stakingContract: sc, proposalThreshold: pt, profile, ...core } = cfg;
  const { quoteDecimals, quoteSymbol, ...pool } = cfg.pool;
  const v6 = v5.stakingContract || v5.governance || v5.profile || v5.pool.quoteDecimals !== undefined
    ? { v6: { stakingContract: sc, proposalThreshold: pt, profile, quoteDecimals, quoteSymbol } } : {};
  return { ...cfg, hash: keccak256(stringToHex(stringify({ ...core, pool, base: base.hash, ...v6 }))) };
}

/** Suite v6: v5 with LockStaking, fee split 30/50/20, a 36.9 DRIVE proposal threshold
 *  and the float in a tDRIVE/USDC pool (config/v6.json). */
export function loadSuiteConfigV6(overrides: Parameters<typeof loadSuiteConfig>[0] = {}): SuiteConfigV5 {
  const v6 = JSON.parse(readFileSync(new URL('../../config/v6.json', import.meta.url), 'utf8')) as V5File;
  return loadSuiteConfigV5({ ...overrides, v5: v6 });
}

/** Genesis rows in table order; the early-contributor row split into one row per wallet. */
export function genesisRowsV5(cfg: SuiteConfigV5): { key: string; label: `0x${string}`; amount: bigint }[] {
  const rows: { key: string; amount: bigint }[] = [
    ...(['utilityMining', 'knowledgeMining', 'community', 'faucet', 'liquidity', 'treasury', 'devInfra'] as const).map((k) => ({ key: k, amount: cfg.amounts[k] })),
    ...cfg.earlyContributors.map((r, i) => ({ key: `vesting${i}`, amount: r.amount })),
  ];
  const sum = rows.reduce((s, r) => s + r.amount, 0n);
  if (sum !== SUPPLY) throw new Error(`v5 genesis rows sum to ${sum}, not the supply`);
  return rows.map((r) => ({ ...r, label: stringToHex(r.key, { size: 32 }) }));
}
