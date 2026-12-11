/**
 * Deploys and checks the v4 DRIVE testnet economy. Shared by scripts/deploy-v4.ts and test/EconomyV4.ts, so the deploy is what the tests run.
 *
 * Order: Genesis (8 pools) → Test DRIVE → Test USDC → timelocks → StakingVault (stDRIVE) → Governor on stDRIVE →
 * timelock roles → [RegistryAnchor] → FeeVault → FeeRouter → mining vaults v4 → reserve vaults → the two reward
 * waves → contributor vesting → LiquidityManager → genesis.distribute → staking.finishSetup(slashers = mining vaults)
 * → drand → StorageEscrow (fee to FeeVault) → ProviderRegistry → deployer renounces the timelock admin roles.
 *
 * The treasury share of fees and slashed DRIVE go to the standard timelock (the DAO's account): the ReserveVault
 * treasury pays out of a fixed DRIVE reserve and would lock anything else sent to it.
 */
import { readFileSync } from 'node:fs';
import { getAddress, type Address, type Hex, zeroAddress } from 'viem';
import { emissionTable, firstYearTable } from '../../../protocol/src/emission.ts';
import { SUPPLY } from './config.ts';
import { genesisRowsV4, type SuiteConfigV4 } from './configV4.ts';
import { ROLE, type Check, type DeploymentRecord, type SuiteEnv } from './suite.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */

export function newRecordV4(cfg: SuiteConfigV4, deployer: Address): DeploymentRecord {
  return { chainId: cfg.base.chainId, configHash: cfg.hash, profile: 'v4', timing: cfg.base.timingProfile, deployer, contracts: {}, steps: {} };
}

export async function deploySuiteV4(env: SuiteEnv, cfg: SuiteConfigV4, record: DeploymentRecord, save: (r: DeploymentRecord) => void) {
  const { viem, publicClient, deployer } = env;
  const log = env.log ?? (() => undefined);
  const me = getAddress(deployer.account.address);
  const b = cfg.base;
  if (record.configHash !== cfg.hash) throw new Error('the deployment record was made under another config; start a new record');
  if (getAddress(record.deployer) !== me) throw new Error(`the record belongs to deployer ${record.deployer}, not ${me}`);
  if ((await publicClient.getChainId()) !== record.chainId) throw new Error('wrong chain for this record');

  const handles: Record<string, any> = {};
  const contract = async (key: string, name: string, args: () => unknown[]) => {
    const prev = record.contracts[key];
    if (prev) {
      const code = await publicClient.getCode({ address: prev.address });
      if (!code || code === '0x') throw new Error(`${key} is recorded at ${prev.address} but has no code there`);
      handles[key] = await viem.getContractAt(name, prev.address);
      log(`  = ${key.padEnd(16)} ${prev.address} (recorded)`);
      return handles[key];
    }
    const a = args();
    // A public RPC behind a load balancer may not know a transaction it just accepted; hardhat-viem looks it up at
    // once and throws. The transaction is sent by then, so wait for its receipt instead of deploying it twice.
    let hash: Hex;
    let c: any = null;
    try {
      const sent = await viem.sendDeploymentTransaction(name, a, { client: { wallet: deployer } });
      hash = sent.deploymentTransaction.hash; c = sent.contract;
    } catch (err) {
      const m = /Transaction with hash "(0x[0-9a-fA-F]{64})" could not be found/.exec(String((err as { shortMessage?: string }).shortMessage ?? err));
      if (!m) throw err;
      hash = m[1] as Hex;
      log(`  … ${key} sent as ${hash}; the RPC lags, waiting for its receipt`);
    }
    const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (receipt.status !== 'success') throw new Error(`${key} deployment reverted`);
    const address = getAddress((c?.address ?? receipt.contractAddress) as Hex);
    c = c ?? await viem.getContractAt(name, address);
    record.contracts[key] = { name, address, args: a, tx: hash, block: receipt.blockNumber, gasUsed: receipt.gasUsed };
    save(record);
    log(`  + ${key.padEnd(16)} ${address}  gas ${receipt.gasUsed}`);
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

  if (record.start === undefined) {
    const block = await publicClient.getBlock();
    record.start = (BigInt(block.timestamp) / 60n) * 60n;
    save(record);
  }
  const start = record.start;
  const t = b.t;
  const rows = genesisRowsV4(cfg);

  const genesis = await contract('genesis', 'Genesis', () => [rows.map((r) => r.label), rows.map((r) => r.amount), SUPPLY, me]);
  const token = await contract('token', 'TestDRIVE', () => [genesis.address]);
  const usdc = await contract('usdc', 'TestUSDC', () => []);
  const timelock = await contract('timelock', 'DriveTimelock', () => [BigInt(t.timelockDelay), [], [zeroAddress], me]);
  const timelockHigh = await contract('timelockHigh', 'DriveTimelock', () => [BigInt(t.highRiskExtraDelay), [timelock.address], [zeroAddress], me]);
  const staking = await contract('staking', 'StakingVault', () => [
    token.address, timelock.address, timelock.address, [usdc.address, token.address], cfg.staking.bounds,
    cfg.staking.unstakeDelay, cfg.staking.nodeBond, cfg.staking.evaluatorBond, me,
  ]);
  const governor = await contract('governor', 'DriveGovernor', () => [
    staking.address, timelock.address, t.votingDelay, t.votingPeriod, b.proposalThreshold, b.quorumBps, b.guardian,
  ]);
  await step('timelock.proposer=governor', () => timelock.write.grantRole([ROLE.proposer, governor.address], as));
  await step('timelock.canceller=governor', () => timelock.write.grantRole([ROLE.canceller, governor.address], as));
  await step('timelockHigh.canceller=guardian', () => timelockHigh.write.grantRole([ROLE.canceller, b.guardian], as));

  let registryAnchor: any = null;
  if (b.registry) {
    const fx = JSON.parse(readFileSync(new URL(`../../${b.registry.fixture}`, import.meta.url), 'utf8')) as { vkHash: Hex; committeeHash: Hex };
    registryAnchor = await contract('registryAnchor', 'RegistryAnchor', () => [fx.vkHash, fx.committeeHash, b.evaluators, b.threshold, b.registry!.publisherThreshold, me]);
    for (const [i, p] of b.registry.publishers.entries()) await step(`registryAnchor.publisher${i}`, () => registryAnchor.write.setPublisher([p, true], as));
  }

  const feeVault = await contract('feeVault', 'FeeVault', () => [timelock.address, timelock.address, staking.address, cfg.feeSplit]);
  const feeRouter = await contract('feeRouter', 'FeeRouter', () => [feeVault.address]);

  const mining = (reserve: bigint, firstYear: boolean, baseline: bigint) => [
    token.address, firstYear ? firstYearTable(reserve) : emissionTable(reserve), start, BigInt(t.miningChallengeWindow),
    timelockHigh.address, b.guardian, b.evaluators, b.threshold, registryAnchor ? registryAnchor.address : zeroAddress,
    staking.address, baseline,
  ];
  const utilityMining = await contract('utilityMining', 'MiningVaultV4', () => mining(cfg.amounts.utilityMining, false, cfg.baselineBytes));
  const knowledgeMining = await contract('knowledgeMining', 'MiningVaultV4', () => mining(cfg.amounts.knowledgeMining, true, 0n));
  const devInfra = await contract('devInfra', 'ReserveVault', () => [
    token.address, cfg.amounts.devInfra, start, BigInt(t.devCliff), BigInt(t.devDuration), 0n, 0n, timelock.address,
  ]);
  const capBps = (b.treasuryPeriodCap * 10_000n) / b.amounts.treasury;
  const treasury = await contract('treasury', 'ReserveVault', () => [
    token.address, cfg.amounts.treasury, start, 0n, 0n, BigInt(t.treasuryPeriod), (cfg.amounts.treasury * capBps) / 10_000n, timelock.address,
  ]);
  const waves = (reserve: bigint) => [token.address, reserve, start, BigInt(t.waveLength), BigInt(t.waveChallengeWindow), timelockHigh.address, b.communityPublisher, b.guardian];
  const community = await contract('community', 'CommunityWaves', () => waves(cfg.amounts.community));
  const city = await contract('city', 'CommunityWaves', () => waves(cfg.amounts.city));
  const vesting: any[] = [];
  for (const [i, r] of cfg.earlyContributors.entries()) {
    vesting.push(await contract(`vesting${i}`, 'ContributorVesting', () => [r.beneficiary, start, BigInt(t.ecDuration), BigInt(t.ecCliff)]));
  }
  const liquidity = await contract('liquidity', 'LiquidityManager', () => [
    token.address, timelock.address, timelock.address, cfg.spacing, cfg.tranches, cfg.thresholds, [staking.address, utilityMining.address],
  ]);
  const byKey: Record<string, Address> = {
    utilityMining: utilityMining.address, knowledgeMining: knowledgeMining.address, city: city.address, community: community.address,
    devInfra: devInfra.address, treasury: treasury.address, liquidity: liquidity.address,
    ...Object.fromEntries(vesting.map((v, i) => [`vesting${i}`, v.address])),
  };
  await step('genesis.distribute', () => genesis.write.distribute([token.address, rows.map((r) => byKey[r.key]!)], as));
  await step('staking.finishSetup', () => staking.write.finishSetup([[utilityMining.address, knowledgeMining.address]], as));

  const drand = b.market.drandBlockSeconds > 0n ? await contract('drandVerifier', 'DrandVerifier', () => []) : null;
  const escrow = await contract('escrow', 'StorageEscrow', () => [b.market.drandBlockSeconds, drand ? drand.address : zeroAddress, feeVault.address]);
  const registry = await contract('registry', 'ProviderRegistry', () => [
    usdc.address, b.market.minStake, BigInt(t.unbondingSeconds), escrow.address, b.market.slashBps,
  ]);

  await step('timelock.renounceAdmin', () => timelock.write.renounceRole([ROLE.admin, me], as));
  await step('timelockHigh.renounceAdmin', () => timelockHigh.write.renounceRole([ROLE.admin, me], as));

  return {
    genesis, token, usdc, timelock, timelockHigh, staking, governor, registryAnchor, feeVault, feeRouter, utilityMining, knowledgeMining,
    devInfra, treasury, community, city, vesting, liquidity, drand, escrow, registry,
  };
}
export type SuiteV4 = Awaited<ReturnType<typeof deploySuiteV4>>;

const eq = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b;

/** Reads the deployed v4 suite back and checks balances, wiring, parameters and that the deployer kept nothing. */
export async function checkSuiteV4(env: SuiteEnv, cfg: SuiteConfigV4, s: SuiteV4, record: DeploymentRecord): Promise<Check[]> {
  const out: Check[] = [];
  const me = getAddress(env.deployer.account.address);
  const b = cfg.base;
  const check = (name: string, got: unknown, want: unknown) => out.push({ name, ok: eq(got, want), detail: `${String(got)}${eq(got, want) ? '' : ` ≠ ${String(want)}`}` });
  const truth = (name: string, ok: boolean, detail = '') => out.push({ name, ok, detail });

  check('token.totalSupply = 369,000,000e18', await s.token.read.totalSupply(), SUPPLY);
  check('genesis.done', await s.genesis.read.done(), true);
  check('genesis balance = 0', await s.token.read.balanceOf([s.genesis.address]), 0n);
  check('deployer balance = 0', await s.token.read.balanceOf([me]), 0n);
  const pools: [string, any, bigint][] = [
    ['utilityMining', s.utilityMining, cfg.amounts.utilityMining], ['knowledgeMining', s.knowledgeMining, cfg.amounts.knowledgeMining],
    ['city', s.city, cfg.amounts.city], ['community', s.community, cfg.amounts.community], ['devInfra', s.devInfra, cfg.amounts.devInfra],
    ['treasury', s.treasury, cfg.amounts.treasury], ['liquidity', s.liquidity, cfg.amounts.liquidity],
    ...cfg.earlyContributors.map((r, i) => [`vesting${i}`, s.vesting[i], r.amount] as [string, any, bigint]),
  ];
  const fresh = !record.checkedAt;
  let sum = 0n;
  for (const [k, c, want] of pools) {
    const bal = await s.token.read.balanceOf([c.address]);
    sum += bal;
    if (fresh) check(`${k} balance`, bal, want);
  }
  if (fresh) check('Σ pool balances = supply', sum, SUPPLY);
  truth('pool addresses are distinct', new Set(pools.map(([, c]) => c.address.toLowerCase())).size === pools.length);

  // Staking and governance on stDRIVE.
  check('staking.drive', await s.staking.read.drive(), s.token.address);
  check('staking.controller = timelock', await s.staking.read.controller(), s.timelock.address);
  check('staking.treasury = timelock', await s.staking.read.treasury(), s.timelock.address);
  check('staking.setup cleared', await s.staking.read.setup(), zeroAddress);
  check('staking: utility vault slashes', await s.staking.read.isSlasher([s.utilityMining.address]), true);
  check('staking: knowledge vault slashes', await s.staking.read.isSlasher([s.knowledgeMining.address]), true);
  check('staking: deployer does not slash', await s.staking.read.isSlasher([me]), false);
  check('staking.nodeBond', await s.staking.read.nodeBond(), cfg.staking.nodeBond);
  check('staking.evaluatorBond', await s.staking.read.evaluatorBond(), cfg.staking.evaluatorBond);
  check('staking.unstakeDelay', await s.staking.read.unstakeDelay(), cfg.staking.unstakeDelay);
  check('staking.CLOCK_MODE', await s.staking.read.CLOCK_MODE(), 'mode=timestamp');
  check('governor.token = stDRIVE', await s.governor.read.token(), s.staking.address);
  check('governor.timelock', await s.governor.read.timelock(), s.timelock.address);
  check('governor.proposalThreshold', await s.governor.read.proposalThreshold(), b.proposalThreshold);
  check('governor.proposalGuardian', await s.governor.read.proposalGuardian(), b.guardian);

  // Fees.
  check('feeRouter.feeVault', await s.feeRouter.read.feeVault(), s.feeVault.address);
  check('feeRouter.FEE_BPS', await s.feeRouter.read.FEE_BPS(), 369n);
  check('feeVault.controller = timelock', await s.feeVault.read.controller(), s.timelock.address);
  check('feeVault.treasury = timelock', await s.feeVault.read.treasury(), s.timelock.address);
  check('feeVault.staking', await s.feeVault.read.staking(), s.staking.address);
  check('feeVault split 50/30/20', [await s.feeVault.read.treasuryBps(), await s.feeVault.read.stakersBps(), await s.feeVault.read.liquidityBps()].join('/'), cfg.feeSplit.join('/'));
  check('escrow.FEE_VAULT', await s.escrow.read.FEE_VAULT(), s.feeVault.address);

  // Mining.
  for (const [k, v, reserve, baseline] of [['utilityMining', s.utilityMining, cfg.amounts.utilityMining, cfg.baselineBytes], ['knowledgeMining', s.knowledgeMining, cfg.amounts.knowledgeMining, 0n]] as const) {
    check(`${k}.admin = high-risk timelock`, await v.read.admin(), s.timelockHigh.address);
    check(`${k}.guardian`, await v.read.guardian(), b.guardian);
    check(`${k}.reserve`, await v.read.reserve(), reserve);
    check(`${k}.staking`, await v.read.staking(), s.staking.address);
    check(`${k}.baseline0`, await v.read.baseline0(), baseline);
    check(`${k}.threshold`, await v.read.threshold(), b.threshold);
    if (s.registryAnchor) check(`${k}.registryAnchor`, await v.read.registryAnchor(), s.registryAnchor.address);
  }

  // Liquidity.
  check('liquidity.controller = timelock', await s.liquidity.read.controller(), s.timelock.address);
  check('liquidity.sink = timelock', await s.liquidity.read.sink(), s.timelock.address);
  check('liquidity.spacing', await s.liquidity.read.spacing(), cfg.spacing);
  check('liquidity.amounts', ((await s.liquidity.read.amounts()) as bigint[]).join(','), cfg.tranches.join(','));
  check('liquidity.thresholds', ((await s.liquidity.read.thresholds()) as bigint[]).join(','), cfg.thresholds.join(','));

  // Reserve vaults, waves, vesting.
  for (const [k, v] of [['devInfra', s.devInfra], ['treasury', s.treasury]] as const) check(`${k}.controller = timelock`, await v.read.controller(), s.timelock.address);
  for (const [k, v, reserve] of [['community', s.community, cfg.amounts.community], ['city', s.city, cfg.amounts.city]] as const) {
    check(`${k}.admin = high-risk timelock`, await v.read.admin(), s.timelockHigh.address);
    check(`${k}.waveCap = 3.69% of reserve`, await v.read.waveCap(), (reserve * 369n) / 10_000n);
  }
  for (const [i, r] of cfg.earlyContributors.entries()) check(`vesting${i}.owner = beneficiary`, await s.vesting[i].read.owner(), r.beneficiary);

  // Governance: who may propose, execute, cancel; nobody else may, and the deployer kept no privilege.
  const tl = s.timelock; const hi = s.timelockHigh;
  check('timelock.minDelay', await tl.read.getMinDelay(), BigInt(b.t.timelockDelay));
  check('timelockHigh.minDelay', await hi.read.getMinDelay(), BigInt(b.t.highRiskExtraDelay));
  check('timelock: governor proposes', await tl.read.hasRole([ROLE.proposer, s.governor.address]), true);
  check('timelock: governor cancels', await tl.read.hasRole([ROLE.canceller, s.governor.address]), true);
  check('timelock: anyone executes', await tl.read.hasRole([ROLE.executor, zeroAddress]), true);
  check('timelockHigh: standard timelock proposes', await hi.read.hasRole([ROLE.proposer, tl.address]), true);
  check('timelockHigh: guardian cancels', await hi.read.hasRole([ROLE.canceller, b.guardian]), true);
  check('timelockHigh: anyone executes', await hi.read.hasRole([ROLE.executor, zeroAddress]), true);
  for (const [name, c] of [['timelock', tl], ['timelockHigh', hi]] as const) {
    for (const [who, a] of [['deployer', me], ['guardian', b.guardian]] as const) {
      check(`${name}: ${who} is not admin`, await c.read.hasRole([ROLE.admin, a]), false);
      check(`${name}: ${who} does not propose`, await c.read.hasRole([ROLE.proposer, a]), false);
    }
    check(`${name}: governor is not admin`, await c.read.hasRole([ROLE.admin, s.governor.address]), false);
    check(`${name}: deployer cannot cancel`, await c.read.hasRole([ROLE.canceller, me]), false);
  }
  check('timelockHigh: governor does not propose directly', await hi.read.hasRole([ROLE.proposer, s.governor.address]), false);
  check('timelock: guardian cannot cancel directly (it cancels through the governor)', await tl.read.hasRole([ROLE.canceller, b.guardian]), false);
  check('registry.ESCROW', await s.registry.read.ESCROW(), s.escrow.address);
  return out;
}
