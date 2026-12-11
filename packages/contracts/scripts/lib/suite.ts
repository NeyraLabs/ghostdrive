/**
 * Deploys and checks the whole DRIVE testnet economy. Shared by scripts/deploy-testnet.ts (Base Sepolia) and
 * the end-to-end tests (Hardhat network), so the code that deploys the testnet is the code the tests exercise.
 *
 * Order: Genesis → Test DRIVE (whole supply to Genesis) → [Test USDC] → timelocks → governor → timelock roles →
 * mining vaults → reserve vaults → community waves → contributor vesting → genesis.distribute (one transaction) →
 * drand verifier → storage escrow → provider registry → deployer renounces the timelock admin roles → checks.
 *
 * Idempotent: every contract and every transaction is recorded in the deployment record as it lands; a re-run skips
 * what is recorded (and still has code), so a run that stopped half-way can be resumed with the same command.
 */
import { readFileSync } from 'node:fs';
import { getAddress, getContractAddress, keccak256, stringToHex, zeroAddress, type Address, type Hex } from 'viem';
import { emissionTable, firstYearTable } from '../../../protocol/src/emission.ts';
import { genesisRows, SUPPLY, type SuiteConfig } from './config.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Viem = any;
type Client = any;

export interface ContractRecord { name: string; address: Address; args: unknown[]; tx: Hex | null; block: bigint | null; gasUsed: bigint | null; recovered?: boolean }
export interface DeploymentRecord {
  chainId: number;
  configHash: Hex;
  profile: string;
  timing: string;
  deployer: Address;
  start?: bigint;
  contracts: Record<string, ContractRecord>;
  steps: Record<string, { tx: Hex; gasUsed: bigint }>;
  checkedAt?: string;
}

export interface ArtifactReader {
  readArtifact(name: string): Promise<{
    deployedBytecode?: string;
    immutableReferences?: Record<string, { start: number; length: number }[]>;
    deployedLinkReferences?: Record<string, Record<string, { start: number; length: number }[]>>;
  }>;
}

export interface SuiteEnv {
  viem: Viem;
  publicClient: Client;
  deployer: Client;
  log?: (line: string) => void;
  /** When given (the deploy scripts pass Hardhat's), adopted code is checked against the artifact bytecode. */
  artifacts?: ArtifactReader;
}

/**
 * True when `code` is the artifact's deployed bytecode, with the immutable and linked-library ranges masked:
 * those bytes are filled in at deployment, so they differ from the artifact while the contract is the same.
 */
export function sameDeployedBytecode(code: string, artifact: Awaited<ReturnType<ArtifactReader['readArtifact']>>): boolean {
  const want = artifact.deployedBytecode?.toLowerCase();
  const got = code.toLowerCase();
  if (!want || want === '0x' || got.length !== want.length) return false;
  const masked = new Array<boolean>(got.length).fill(false);
  const mask = (refs?: { start: number; length: number }[]) => {
    for (const r of refs ?? []) for (let i = 0; i < r.length * 2; i++) masked[2 + r.start * 2 + i] = true;
  };
  for (const refs of Object.values(artifact.immutableReferences ?? {})) mask(refs);
  for (const libs of Object.values(artifact.deployedLinkReferences ?? {})) for (const refs of Object.values(libs)) mask(refs);
  for (let i = 0; i < got.length; i++) if (!masked[i] && got[i] !== want[i]) return false;
  return true;
}

/**
 * Refuses to adopt code that is not the named contract's bytecode. A recorded or recovered address having
 * *some* code proves nothing about which contract it is: a swapped record entry, or another transaction of
 * the deployer's landing at the predicted CREATE address, would otherwise be wired and funded as this pool.
 */
export async function verifyAdoptedBytecode(env: SuiteEnv, key: string, name: string, address: Address, code: string): Promise<void> {
  if (!env.artifacts) return;
  const artifact = await env.artifacts.readArtifact(name);
  if (!sameDeployedBytecode(code, artifact)) {
    throw new Error(`${key} at ${address} does not hold ${name} bytecode; refusing to adopt it`);
  }
}

export const ROLE = {
  admin: `0x${'0'.repeat(64)}` as Hex,
  proposer: keccak256(stringToHex('PROPOSER_ROLE')),
  executor: keccak256(stringToHex('EXECUTOR_ROLE')),
  canceller: keccak256(stringToHex('CANCELLER_ROLE')),
};

export function newRecord(cfg: SuiteConfig, deployer: Address): DeploymentRecord {
  return { chainId: cfg.chainId, configHash: cfg.hash, profile: cfg.profile, timing: cfg.timingProfile, deployer, contracts: {}, steps: {} };
}

/** Deploys whatever is missing and returns contract handles keyed like the record. */
export async function deploySuite(env: SuiteEnv, cfg: SuiteConfig, record: DeploymentRecord, save: (r: DeploymentRecord) => void) {
  const { viem, publicClient, deployer } = env;
  const log = env.log ?? (() => undefined);
  const me = getAddress(deployer.account.address);
  if (record.configHash !== cfg.hash) throw new Error('the deployment record was made under another config; start a new record or restore the config');
  if (getAddress(record.deployer) !== me) throw new Error(`the record belongs to deployer ${record.deployer}, not ${me}`);
  const chainId = await publicClient.getChainId();
  if (chainId !== record.chainId) throw new Error(`connected to chain ${chainId}, record is for ${record.chainId}`);

  const handles: Record<string, any> = {};
  const contract = async (key: string, name: string, args: () => unknown[]) => {
    const prev = record.contracts[key];
    if (prev) {
      const code = await publicClient.getCode({ address: prev.address });
      if (code && code !== '0x') {
        await verifyAdoptedBytecode(env, key, name, prev.address, code);
        handles[key] = await viem.getContractAt(name, prev.address);
        log(`  = ${key.padEnd(16)} ${prev.address} (recorded)`);
        return handles[key];
      }
      throw new Error(`${key} is recorded at ${prev.address} but has no code there`);
    }
    const a = args();
    const nonce = await publicClient.getTransactionCount({ address: deployer.account.address, blockTag: 'pending' });
    let sent;
    try {
      sent = await viem.sendDeploymentTransaction(name, a, { client: { wallet: deployer } });
    } catch (err) {
      // A load-balanced public RPC can accept the transaction and then not find it on the next call.
      // The contract still lands at the CREATE address of this nonce; record it from there.
      const predicted = getContractAddress({ from: deployer.account.address, nonce: BigInt(nonce) });
      for (let i = 0; i < 30; i++) {
        const code = await publicClient.getCode({ address: predicted });
        if (code && code !== '0x') {
          await verifyAdoptedBytecode(env, key, name, predicted, code);
          record.contracts[key] = { name, address: predicted, args: a, tx: null, block: null, gasUsed: null, recovered: true };
          save(record);
          log(`  + ${key.padEnd(16)} ${predicted}  (recovered after RPC error)`);
          handles[key] = await viem.getContractAt(name, predicted);
          return handles[key];
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
      throw err;
    }
    const { contract: c, deploymentTransaction: tx } = sent;
    const receipt = await publicClient.waitForTransactionReceipt({ hash: tx.hash });
    if (receipt.status !== 'success') throw new Error(`${key} deployment reverted`);
    record.contracts[key] = { name, address: getAddress(c.address), args: a, tx: tx.hash, block: receipt.blockNumber, gasUsed: receipt.gasUsed };
    save(record);
    log(`  + ${key.padEnd(16)} ${c.address}  gas ${receipt.gasUsed}`);
    handles[key] = c;
    return c;
  };
  const step = async (key: string, send: () => Promise<Hex>) => {
    if (record.steps[key]) { log(`  = ${key} (recorded)`); return; }
    const hash = await send();
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`${key} reverted`);
    record.steps[key] = { tx: hash, gasUsed: receipt.gasUsed };
    save(record);
    log(`  + ${key}  gas ${receipt.gasUsed}`);
  };
  const as = { account: deployer.account };

  // One start time for every schedule: the moment the vaults are funded (rounded down to the minute).
  if (record.start === undefined) {
    const block = await publicClient.getBlock();
    record.start = (BigInt(block.timestamp) / 60n) * 60n;
    save(record);
  }
  const start = record.start;
  const t = cfg.t;
  const rows = genesisRows(cfg);

  const genesis = await contract('genesis', 'Genesis', () => [rows.map((r) => r.label), rows.map((r) => r.amount), SUPPLY, me]);
  const token = await contract('token', 'TestDRIVE', () => [genesis.address]);
  const usdc = cfg.market.token === 'usdc' ? await contract('usdc', 'TestUSDC', () => []) : null;
  const timelock = await contract('timelock', 'DriveTimelock', () => [BigInt(t.timelockDelay), [], [zeroAddress], me]);
  const timelockHigh = await contract('timelockHigh', 'DriveTimelock', () => [BigInt(t.highRiskExtraDelay), [timelock.address], [zeroAddress], me]);
  const governor = await contract('governor', 'DriveGovernor', () => [
    token.address, timelock.address, t.votingDelay, t.votingPeriod, cfg.proposalThreshold, cfg.quorumBps, cfg.guardian,
  ]);
  await step('timelock.proposer=governor', () => timelock.write.grantRole([ROLE.proposer, governor.address], as));
  await step('timelock.canceller=governor', () => timelock.write.grantRole([ROLE.canceller, governor.address], as));
  await step('timelockHigh.canceller=guardian', () => timelockHigh.write.grantRole([ROLE.canceller, cfg.guardian], as));

  // Suite v3: the registry anchor exists before the vaults, and both vaults are bound to it at construction.
  let registryAnchor: Awaited<ReturnType<typeof contract>> | null = null;
  if (cfg.registry) {
    const reg = cfg.registry;
    const fx = JSON.parse(readFileSync(new URL(`../../${reg.fixture}`, import.meta.url), 'utf8')) as { vkHash: Hex; committeeHash: Hex };
    registryAnchor = await contract('registryAnchor', 'RegistryAnchor', () => [fx.vkHash, fx.committeeHash, cfg.evaluators, cfg.threshold, reg.publisherThreshold, me]);
    for (const [i, p] of reg.publishers.entries()) {
      await step(`registryAnchor.publisher${i}`, () => (registryAnchor as never as { write: { setPublisher: (a: unknown[], o: unknown) => Promise<Hex> } }).write.setPublisher([p, true], as));
    }
  }

  // utility: 369-year halving curve; knowledge: the whole reserve in the first year from `start` 
  const mining = (reserve: bigint, firstYear = false) => [
    token.address, firstYear ? firstYearTable(reserve) : emissionTable(reserve), start, BigInt(t.miningChallengeWindow), timelockHigh.address, cfg.guardian, cfg.evaluators, cfg.threshold,
    registryAnchor ? registryAnchor.address : zeroAddress,
  ];
  const utilityMining = await contract('utilityMining', 'MiningVault', () => mining(cfg.amounts.utilityMining));
  const knowledgeMining = await contract('knowledgeMining', 'MiningVault', () => mining(cfg.amounts.knowledgeMining, true));
  const devInfra = await contract('devInfra', 'ReserveVault', () => [
    token.address, cfg.amounts.devInfra, start, BigInt(t.devCliff), BigInt(t.devDuration), 0n, 0n, timelock.address,
  ]);
  const treasury = await contract('treasury', 'ReserveVault', () => [
    token.address, cfg.amounts.treasury, start, 0n, 0n, BigInt(t.treasuryPeriod), cfg.treasuryPeriodCap, timelock.address,
  ]);
  const community = await contract('community', 'CommunityWaves', () => [
    token.address, cfg.amounts.community, start, BigInt(t.waveLength), BigInt(t.waveChallengeWindow), timelockHigh.address, cfg.communityPublisher, cfg.guardian,
  ]);
  const vesting: any[] = [];
  for (const [i, r] of cfg.earlyContributors.entries()) {
    vesting.push(await contract(`vesting${i}`, 'ContributorVesting', () => [r.beneficiary, start, BigInt(t.ecDuration), BigInt(t.ecCliff)]));
  }
  const byKey: Record<string, Address> = {
    utilityMining: utilityMining.address, knowledgeMining: knowledgeMining.address, devInfra: devInfra.address,
    community: community.address, treasury: treasury.address,
    ...Object.fromEntries(vesting.map((v, i) => [`vesting${i}`, v.address])),
  };
  await step('genesis.distribute', () => genesis.write.distribute([token.address, rows.map((r) => byKey[r.key]!)], as));

  const drand = cfg.market.drandBlockSeconds > 0n ? await contract('drandVerifier', 'DrandVerifier', () => []) : null;
  const escrow = await contract('escrow', 'StorageEscrow', () => [cfg.market.drandBlockSeconds, drand ? drand.address : zeroAddress, zeroAddress]); // suites before v4: no protocol fee
  const marketToken = usdc ?? token;
  const registry = await contract('registry', 'ProviderRegistry', () => [
    marketToken.address, cfg.market.minStake, BigInt(t.unbondingSeconds), escrow.address, cfg.market.slashBps,
  ]);

  await step('timelock.renounceAdmin', () => timelock.write.renounceRole([ROLE.admin, me], as));
  await step('timelockHigh.renounceAdmin', () => timelockHigh.write.renounceRole([ROLE.admin, me], as));

  return { genesis, token, usdc, marketToken, timelock, timelockHigh, governor, utilityMining, knowledgeMining, devInfra, treasury, community, vesting, drand, escrow, registry, registryAnchor };
}
export type Suite = Awaited<ReturnType<typeof deploySuite>>;

export interface Check { name: string; ok: boolean; detail: string }

const eq = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b;

/**
 * Reads the deployed suite back from the chain and checks the wiring: balances and their sum, roles, admins,
 * parameters, and that the deployer kept no privilege. Returns every check; the caller fails on any `ok: false`.
 */
export async function checkSuite(env: SuiteEnv, cfg: SuiteConfig, s: Suite, record: DeploymentRecord): Promise<Check[]> {
  const out: Check[] = [];
  const me = getAddress(env.deployer.account.address);
  const check = (name: string, got: unknown, want: unknown) => out.push({ name, ok: eq(got, want), detail: `${String(got)}${eq(got, want) ? '' : ` ≠ ${String(want)}`}` });
  const truth = (name: string, ok: boolean, detail = '') => out.push({ name, ok, detail });

  // Supply and segregated balances.
  check('token.totalSupply = 369,000,000e18', await s.token.read.totalSupply(), SUPPLY);
  check('genesis.done', await s.genesis.read.done(), true);
  check('genesis.distributor cleared', await s.genesis.read.distributor(), zeroAddress);
  check('genesis balance = 0', await s.token.read.balanceOf([s.genesis.address]), 0n);
  check('deployer balance = 0', await s.token.read.balanceOf([me]), 0n);
  const vaults: [string, any, bigint][] = [
    ['utilityMining', s.utilityMining, cfg.amounts.utilityMining], ['knowledgeMining', s.knowledgeMining, cfg.amounts.knowledgeMining],
    ['devInfra', s.devInfra, cfg.amounts.devInfra], ['community', s.community, cfg.amounts.community], ['treasury', s.treasury, cfg.amounts.treasury],
    ...cfg.earlyContributors.map((r, i) => [`vesting${i}`, s.vesting[i], r.amount] as [string, any, bigint]),
  ];
  let sum = 0n;
  const fresh = !record.checkedAt; // balances move once the flows start; exact amounts are checked on the first run
  for (const [k, c, want] of vaults) {
    const bal = await s.token.read.balanceOf([c.address]);
    sum += bal;
    if (fresh) check(`${k} balance`, bal, want);
  }
  if (fresh) check('Σ vault balances = supply', sum, SUPPLY);
  truth('vault addresses are distinct', new Set(vaults.map(([, c]) => c.address.toLowerCase())).size === vaults.length);

  // Mining vaults.
  for (const [k, v, reserve] of [['utilityMining', s.utilityMining, cfg.amounts.utilityMining], ['knowledgeMining', s.knowledgeMining, cfg.amounts.knowledgeMining]] as const) {
    check(`${k}.admin = high-risk timelock`, await v.read.admin(), s.timelockHigh.address);
    check(`${k}.pendingAdmin = 0`, await v.read.pendingAdmin(), zeroAddress);
    check(`${k}.guardian`, await v.read.guardian(), cfg.guardian);
    if (s.registryAnchor) check(`${k}.registryAnchor bound at genesis`, await v.read.registryAnchor(), s.registryAnchor.address);
    check(`${k}.reserve`, await v.read.reserve(), reserve);
    check(`${k}.cumulativeAt(369) = reserve`, await v.read.cumulativeAt([369n]), reserve);
    check(`${k}.threshold`, await v.read.threshold(), cfg.threshold);
    check(`${k}.token`, await v.read.token(), s.token.address);
    const evs = (await v.read.evaluators()) as Address[];
    truth(`${k}.evaluators`, evs.length === cfg.evaluators.length && evs.every((e, i) => eq(e, cfg.evaluators[i])), evs.join(','));
    check(`${k}.challengeWindow`, await v.read.challengeWindow(), BigInt(cfg.t.miningChallengeWindow));
  }
  // Reserve vaults, community, vesting.
  for (const [k, v] of [['devInfra', s.devInfra], ['treasury', s.treasury]] as const) {
    check(`${k}.controller = timelock`, await v.read.controller(), s.timelock.address);
    check(`${k}.token`, await v.read.token(), s.token.address);
  }
  check('treasury.periodCap', await s.treasury.read.periodCap(), cfg.treasuryPeriodCap);
  check('devInfra.cliff', await s.devInfra.read.cliff(), BigInt(cfg.t.devCliff));
  check('community.admin = high-risk timelock', await s.community.read.admin(), s.timelockHigh.address);
  check('community.publisher', await s.community.read.publisher(), cfg.communityPublisher);
  check('community.guardian', await s.community.read.guardian(), cfg.guardian);
  check('community.waveCap = 3.69% of reserve', await s.community.read.waveCap(), (cfg.amounts.community * 369n) / 10_000n);
  for (const [i, r] of cfg.earlyContributors.entries()) {
    check(`vesting${i}.owner = beneficiary`, await s.vesting[i].read.owner(), r.beneficiary);
    check(`vesting${i}.cliff`, await s.vesting[i].read.cliff(), (record.start ?? 0n) + BigInt(cfg.t.ecCliff));
  }

  // Governance: who may propose, execute, cancel; nobody else may.
  const tl = s.timelock; const hi = s.timelockHigh;
  check('timelock.minDelay', await tl.read.getMinDelay(), BigInt(cfg.t.timelockDelay));
  check('timelockHigh.minDelay', await hi.read.getMinDelay(), BigInt(cfg.t.highRiskExtraDelay));
  check('timelock: governor proposes', await tl.read.hasRole([ROLE.proposer, s.governor.address]), true);
  check('timelock: governor cancels', await tl.read.hasRole([ROLE.canceller, s.governor.address]), true);
  check('timelock: anyone executes', await tl.read.hasRole([ROLE.executor, zeroAddress]), true);
  check('timelockHigh: standard timelock proposes', await hi.read.hasRole([ROLE.proposer, tl.address]), true);
  check('timelockHigh: guardian cancels', await hi.read.hasRole([ROLE.canceller, cfg.guardian]), true);
  check('timelockHigh: anyone executes', await hi.read.hasRole([ROLE.executor, zeroAddress]), true);
  for (const [name, c] of [['timelock', tl], ['timelockHigh', hi]] as const) {
    for (const [who, a] of [['deployer', me], ['guardian', cfg.guardian]] as const) {
      check(`${name}: ${who} is not admin`, await c.read.hasRole([ROLE.admin, a]), false);
      check(`${name}: ${who} does not propose`, await c.read.hasRole([ROLE.proposer, a]), false);
    }
    check(`${name}: governor is not admin`, await c.read.hasRole([ROLE.admin, s.governor.address]), false);
    check(`${name}: deployer cannot cancel`, await c.read.hasRole([ROLE.canceller, me]), false);
  }
  check('timelockHigh: governor does not propose directly', await hi.read.hasRole([ROLE.proposer, s.governor.address]), false);
  check('timelock: guardian cannot cancel directly (it cancels through the governor)', await tl.read.hasRole([ROLE.canceller, cfg.guardian]), false);
  check('governor.token', await s.governor.read.token(), s.token.address);
  check('governor.timelock', await s.governor.read.timelock(), tl.address);
  check('governor.votingDelay', await s.governor.read.votingDelay(), BigInt(cfg.t.votingDelay));
  check('governor.votingPeriod', await s.governor.read.votingPeriod(), BigInt(cfg.t.votingPeriod));
  check('governor.proposalThreshold', await s.governor.read.proposalThreshold(), cfg.proposalThreshold);
  check('governor.quorumNumerator (bps)', await s.governor.read['quorumNumerator']([]), cfg.quorumBps);
  check('governor.proposalGuardian', await s.governor.read.proposalGuardian(), cfg.guardian);
  check('governor.CLOCK_MODE', await s.governor.read.CLOCK_MODE(), 'mode=timestamp');

  // Market.
  check('registry.TOKEN', await s.registry.read.TOKEN(), s.marketToken.address);
  check('registry.ESCROW', await s.registry.read.ESCROW(), s.escrow.address);
  check('registry.MIN_STAKE', await s.registry.read.MIN_STAKE(), cfg.market.minStake);
  check('escrow.BLOCK_SECONDS', await s.escrow.read.BLOCK_SECONDS(), cfg.market.drandBlockSeconds);
  if (s.drand) {
    check('escrow.DRAND', await s.escrow.read.DRAND(), s.drand.address);
    // A live check that the chain has the EIP-2537 precompiles and the verifier works there.
    const fixture = JSON.parse(readFileSync(new URL('../../test/fixtures/drand-quicknet.json', import.meta.url), 'utf8')) as { rounds: { round: number; signature: string }[] };
    const r = fixture.rounds.find((x) => x.round === 20_000_000)!;
    check('drandVerifier.verify(real quicknet round)', await s.drand.read.verify([BigInt(r.round), `0x${r.signature}`]), true);
  }
  return out;
}
