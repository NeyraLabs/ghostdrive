/**
 * Loads config/economy.json (the vault shares) and config/testnet.json (roles, timings, governance, market) into one
 * checked SuiteConfig. Everything the deploy, the checks, the epoch runner and the tests need comes from here.
 *
 * Hard checks: each economy profile sums to exactly 100,000 pcm and to exactly 369,000,000e18 wei with no remainder
 * anywhere; early-contributor parts split their vault exactly (largest remainder, so no dust either).
 */
import { readFileSync } from 'node:fs';
import { getAddress, keccak256, stringToHex, type Address } from 'viem';

export const WEI = 10n ** 18n;
export const SUPPLY = 369_000_000n * WEI;
export const PCM = 100_000n;

export const VAULT_KEYS = ['utilityMining', 'knowledgeMining', 'devInfra', 'community', 'treasury', 'earlyContributors'] as const;
export type VaultKey = (typeof VAULT_KEYS)[number];

export interface Timings {
  miningChallengeWindow: number; waveLength: number; waveChallengeWindow: number;
  devCliff: number; devDuration: number; treasuryPeriod: number; ecCliff: number; ecDuration: number;
  votingDelay: number; votingPeriod: number; timelockDelay: number; highRiskExtraDelay: number; unbondingSeconds: number;
}

export interface SuiteConfig {
  chainId: number;
  profile: string;
  timingProfile: string;
  amounts: Record<VaultKey, bigint>;
  utilitySplitBps: { storage: bigint; compute: bigint; retrieval: bigint };
  guardian: Address;
  communityPublisher: Address;
  evaluators: Address[];
  threshold: bigint;
  expectedDeployer?: Address;
  earlyContributors: { beneficiary: Address; amount: bigint }[];
  t: Timings;
  proposalThreshold: bigint;
  quorumBps: bigint;
  treasuryPeriodCap: bigint;
  market: { token: 'usdc' | 'drive'; minStake: bigint; slashBps: number; drandBlockSeconds: bigint };
  /** Suite v3: anchor deployed first, vaults bound to it at construction. */
  registry?: { publishers: Address[]; publisherThreshold: bigint; fixture: string };
  /** keccak256 of the canonical config: a deployment record refuses to continue under a different one. */
  hash: `0x${string}`;
}

/** A typo'd or invented key is refused by name instead of silently ignored: the hash would not reflect it either. */
const refuseUnknownKeys = (where: string, obj: unknown, known: readonly string[]): void => {
  if (!obj || typeof obj !== 'object') return;
  for (const k of Object.keys(obj)) if (k !== '$comment' && !known.includes(k)) throw new Error(`${where}: unknown config key "${k}"`);
};

const dir = new URL('../../config/', import.meta.url);
const readJson = (name: string): unknown => JSON.parse(readFileSync(new URL(name, dir), 'utf8'));

export interface EconomyFile {
  active: string;
  supplyDrive: string;
  profiles: Record<string, { source: string; vaults: Record<VaultKey, number> }>;
  utilitySplitBps: { storage: number; compute: number; retrieval: number };
}

/** The six vault amounts in wei for one economy profile. Throws unless they sum to the supply exactly. */
export function vaultAmounts(economy: EconomyFile, profile = economy.active): Record<VaultKey, bigint> {
  const p = economy.profiles[profile];
  if (!p) throw new Error(`no economy profile "${profile}"`);
  if (BigInt(economy.supplyDrive) * WEI !== SUPPLY) throw new Error('supply must be 369,000,000 DRIVE');
  const out = {} as Record<VaultKey, bigint>;
  let pcm = 0n;
  for (const k of VAULT_KEYS) {
    const share = BigInt(p.vaults[k] ?? 0);
    if (share <= 0n) throw new Error(`profile ${profile}: ${k} must be positive`);
    if ((SUPPLY * share) % PCM !== 0n) throw new Error(`profile ${profile}: ${k} leaves dust`);
    out[k] = (SUPPLY * share) / PCM;
    pcm += share;
  }
  if (Object.keys(p.vaults).some((k) => !(VAULT_KEYS as readonly string[]).includes(k))) throw new Error(`profile ${profile}: unknown vault`);
  if (pcm !== PCM) throw new Error(`profile ${profile}: shares sum to ${pcm} pcm, not ${PCM}`);
  const sum = VAULT_KEYS.reduce((s, k) => s + out[k], 0n);
  if (sum !== SUPPLY) throw new Error(`profile ${profile}: amounts sum to ${sum}, not ${SUPPLY}`);
  return out;
}

/** Splits `total` by integer parts with the largest-remainder rule; the result sums to `total` exactly. */
export function splitByParts(total: bigint, parts: readonly bigint[]): bigint[] {
  const sum = parts.reduce((a, b) => a + b, 0n);
  if (sum <= 0n || parts.some((p) => p <= 0n)) throw new Error('parts must be positive');
  const out = parts.map((p) => (total * p) / sum);
  let left = total - out.reduce((a, b) => a + b, 0n);
  const order = parts.map((p, i) => ({ i, r: (total * p) % sum })).sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  for (const { i } of order) { if (left === 0n) break; out[i]! += 1n; left -= 1n; }
  return out;
}

export interface TestnetFile {
  chainId: number;
  roles: { guardian: string; communityPublisher: string; evaluators: string[]; threshold: number; expectedDeployer?: string };
  earlyContributors: { beneficiary: string; parts: number }[];
  timing: string;
  timings: Record<string, Timings>;
  governance: { proposalThresholdDrive: string; quorumBps: Record<string, number> };
  treasury: { periodCapBps: number };
  market: { token: 'usdc' | 'drive'; minStake: string; slashBps: number; drandBlockSeconds: number };
  /** Optional: deploy a RegistryAnchor first and bind both mining vaults to it at construction (suite v3). */
  registry?: { publishers: string[]; publisherThreshold: number; fixture: string };
}

/** Builds the checked config. `overrides` lets tests swap roles (local accounts) and the timing profile. */
export function loadSuiteConfig(overrides: {
  economy?: EconomyFile; testnet?: TestnetFile; profile?: string; timing?: string;
  roles?: Partial<{ guardian: Address; communityPublisher: Address; evaluators: Address[]; threshold: number }>;
  earlyContributors?: { beneficiary: Address; parts: number }[];
  drandBlockSeconds?: number;
  chainId?: number;
  /** null: no anchor, vaults unbound (tests of the economy alone). */
  registry?: null;
} = {}): SuiteConfig {
  const economy = overrides.economy ?? (readJson('economy.json') as EconomyFile);
  const net = overrides.testnet ?? (readJson('testnet.json') as TestnetFile);
  refuseUnknownKeys('economy', economy, ['active', 'supplyDrive', 'profiles', 'utilitySplitBps']);
  for (const p of Object.values(economy.profiles ?? {})) refuseUnknownKeys('economy profile', p, ['source', 'vaults']);
  refuseUnknownKeys('economy utilitySplitBps', economy.utilitySplitBps, ['storage', 'compute', 'retrieval']);
  refuseUnknownKeys('testnet', net, ['chainId', 'network', 'roles', 'earlyContributors', 'timing', 'timings', 'governance', 'treasury', 'market', 'registry']);
  refuseUnknownKeys('roles', net.roles, ['guardian', 'communityPublisher', 'evaluators', 'threshold', 'expectedDeployer']);
  for (const r of net.earlyContributors ?? []) refuseUnknownKeys('early contributor', r, ['beneficiary', 'parts']);
  for (const t of Object.values(net.timings ?? {})) refuseUnknownKeys('timing', t, ['miningChallengeWindow', 'waveLength', 'waveChallengeWindow', 'devCliff', 'devDuration', 'treasuryPeriod', 'ecCliff', 'ecDuration', 'votingDelay', 'votingPeriod', 'timelockDelay', 'highRiskExtraDelay', 'unbondingSeconds']);
  refuseUnknownKeys('governance', net.governance, ['proposalThresholdDrive', 'quorumBps']);
  refuseUnknownKeys('treasury', net.treasury, ['periodCapBps']);
  refuseUnknownKeys('market', net.market, ['token', 'minStake', 'slashBps', 'drandBlockSeconds']);
  if (net.registry) refuseUnknownKeys('registry', net.registry, ['publishers', 'publisherThreshold', 'fixture']);
  const profile = overrides.profile ?? process.env.ECONOMY_PROFILE ?? economy.active;
  const timingProfile = overrides.timing ?? process.env.TIMING_PROFILE ?? net.timing;
  const t = net.timings[timingProfile];
  if (!t) throw new Error(`no timing profile "${timingProfile}"`);
  const amounts = vaultAmounts(economy, profile);
  const split = economy.utilitySplitBps;
  if (split.storage + split.compute + split.retrieval !== 10_000) throw new Error('utility split must sum to 10,000 bps');

  // A local rehearsal chain (31337) may name its own evaluators, since the testnet evaluators' keys are not local.
  const localEvaluators = overrides.chainId === 31337 && process.env.SUITE_EVALUATORS ? { evaluators: process.env.SUITE_EVALUATORS.split(',') } : {};
  const roles = { ...net.roles, ...localEvaluators, ...overrides.roles };
  const evaluators = (roles.evaluators as string[]).map((a) => getAddress(a));
  if (new Set(evaluators).size !== evaluators.length) throw new Error('duplicate evaluator');
  const threshold = BigInt(roles.threshold);
  if (threshold < 1n || threshold > BigInt(evaluators.length)) throw new Error('bad evaluator threshold');

  const ecRows = overrides.earlyContributors ?? net.earlyContributors;
  const ecAmounts = splitByParts(amounts.earlyContributors, ecRows.map((r) => BigInt(r.parts)));
  const earlyContributors = ecRows.map((r, i) => ({ beneficiary: getAddress(r.beneficiary), amount: ecAmounts[i]! }));
  if (earlyContributors.reduce((s, r) => s + r.amount, 0n) !== amounts.earlyContributors) throw new Error('early contributors leave dust');
  if (earlyContributors.length > 26) throw new Error('at most 26 early-contributor wallets (Genesis MAX_ROWS = 32)');

  const quorumBps = net.governance.quorumBps[timingProfile];
  if (quorumBps === undefined) throw new Error(`no quorum for timing ${timingProfile}`);
  const registry = overrides.registry !== null && net.registry ? {
    publishers: net.registry.publishers.map((a) => getAddress(a)),
    publisherThreshold: BigInt(net.registry.publisherThreshold),
    fixture: net.registry.fixture,
  } : undefined;
  if (registry && (registry.publisherThreshold < 1n || registry.publisherThreshold > BigInt(registry.publishers.length))) throw new Error('bad publisher threshold');
  const cfg: Omit<SuiteConfig, 'hash'> = {
    ...(registry ? { registry } : {}),
    chainId: overrides.chainId ?? net.chainId,
    profile,
    timingProfile,
    amounts,
    utilitySplitBps: { storage: BigInt(split.storage), compute: BigInt(split.compute), retrieval: BigInt(split.retrieval) },
    guardian: getAddress(roles.guardian as string),
    communityPublisher: getAddress(roles.communityPublisher as string),
    evaluators,
    threshold,
    ...(roles.expectedDeployer ? { expectedDeployer: getAddress(roles.expectedDeployer) } : {}),
    earlyContributors,
    t,
    proposalThreshold: BigInt(net.governance.proposalThresholdDrive) * WEI,
    quorumBps: BigInt(quorumBps),
    treasuryPeriodCap: (amounts.treasury * BigInt(net.treasury.periodCapBps)) / 10_000n,
    market: {
      token: net.market.token,
      minStake: BigInt(net.market.minStake) * (net.market.token === 'usdc' ? 10n ** 6n : WEI),
      slashBps: net.market.slashBps,
      drandBlockSeconds: BigInt(overrides.drandBlockSeconds ?? net.market.drandBlockSeconds),
    },
  };
  return { ...cfg, hash: keccak256(stringToHex(stringify(cfg))) };
}

/** JSON with bigints as "123n" strings; `parse` reverses it. Used for config hashes and deployment records. */
export const stringify = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `${x}n` : x), 2);
export const parse = <T>(s: string): T =>
  JSON.parse(s, (_k, x) => (typeof x === 'string' && /^-?\d+n$/.test(x) ? BigInt(x.slice(0, -1)) : x)) as T;

/** Genesis rows in table order: the six vaults, the early-contributor row split into one row per wallet. */
export function genesisRows(cfg: SuiteConfig): { key: string; label: `0x${string}`; amount: bigint }[] {
  const rows: { key: string; amount: bigint }[] = [
    { key: 'utilityMining', amount: cfg.amounts.utilityMining },
    { key: 'knowledgeMining', amount: cfg.amounts.knowledgeMining },
    { key: 'devInfra', amount: cfg.amounts.devInfra },
    { key: 'community', amount: cfg.amounts.community },
    { key: 'treasury', amount: cfg.amounts.treasury },
    ...cfg.earlyContributors.map((r, i) => ({ key: `vesting${i}`, amount: r.amount })),
  ];
  const sum = rows.reduce((s, r) => s + r.amount, 0n);
  if (sum !== SUPPLY) throw new Error(`genesis rows sum to ${sum}, not the supply`);
  return rows.map((r) => ({ ...r, label: stringToHex(r.key, { size: 32 }) }));
}
