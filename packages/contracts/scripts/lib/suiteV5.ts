/**
 * Deploys and checks the v5 DRIVE testnet economy. Shared by
 * scripts/deploy-v5.ts and test/EconomyV5.ts, so the deploy is what the tests run.
 *
 * Every contract goes through a CREATE2 factory with a mined salt, so its address starts and ends with the vanity
 * pattern (0x369…369): CreateX on Base Sepolia (permissioned, chain-bound salts), Create2Deployer in tests. A contract
 * is mined only once the contracts it names exist, because its address hashes its constructor arguments.
 *
 * Order: Genesis (8 rows + vesting) → Test DRIVE → Test USDC → timelocks → StakingVault → Governor on stDRIVE →
 * timelock roles → [RegistryAnchor] → FeeVault → FeeRouter → two mining vaults on the 369-year curve (utility with the
 * growth gate, knowledge without) → reserve vaults → community waves → faucet → contributor vesting →
 * genesis.distribute (the 1% float to the guardian Safe, which seeds the Uniswap pool) → staking.finishSetup →
 * drand → StorageEscrow → ProviderRegistry → the deployer renounces the timelock admin roles.
 */
import { readFileSync } from 'node:fs';
import { encodeDeployData, getAddress, keccak256, parseAbi, type Address, type Hex, zeroAddress } from 'viem';
import { emissionTable } from '../../../protocol/src/emission.ts';
import { SUPPLY } from './config.ts';
import { genesisRowsV5, type SuiteConfigV5 } from './configV5.ts';
import { ROLE, type Check, type DeploymentRecord, type SuiteEnv } from './suite.ts';
import { create2Address, effectiveSalt, matches, mineSalt, type VanityMode } from './vanity.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface Factory { mode: VanityMode; address: Address }
export type DeploymentRecordV5 = DeploymentRecord & { factory?: Factory; guardian?: Address };

const CREATEX_ABI = parseAbi(['function deployCreate2(bytes32 salt, bytes initCode) payable returns (address)']);
const LOCAL_ABI = parseAbi(['function deploy(bytes32 salt, bytes initCode) returns (address)']);

export function newRecordV5(cfg: SuiteConfigV5, deployer: Address, factory: Factory, guardian: Address): DeploymentRecordV5 {
  return { chainId: cfg.base.chainId, configHash: cfg.hash, profile: cfg.profile, timing: cfg.base.timingProfile, deployer, contracts: {}, steps: {}, factory, guardian };
}

export async function deploySuiteV5(env: SuiteEnv & { artifacts: { readArtifact(name: string): Promise<{ abi: any; bytecode: string }> } }, cfg: SuiteConfigV5, record: DeploymentRecordV5, save: (r: DeploymentRecordV5) => void) {
  const { viem, publicClient, deployer } = env;
  const log = env.log ?? (() => undefined);
  const me = getAddress(deployer.account.address);
  const b = cfg.base;
  if (record.configHash !== cfg.hash) throw new Error('the deployment record was made under another config; start a new record');
  if (getAddress(record.deployer) !== me) throw new Error(`the record belongs to deployer ${record.deployer}, not ${me}`);
  if ((await publicClient.getChainId()) !== record.chainId) throw new Error('wrong chain for this record');
  const factory = record.factory;
  const guardian = record.guardian;
  if (!factory || !guardian) throw new Error('the v5 record names no factory or guardian');
  const chainId = record.chainId;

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
    const artifact = await env.artifacts.readArtifact(name);
    const initCode = encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode as Hex, args: a });
    const initCodeHash = keccak256(initCode);
    const t0 = Date.now();
    const { salt, address } = await mineSalt({ mode: factory.mode, factory: factory.address, sender: me, chainId, initCodeHash, target: cfg.vanity });
    const code = await publicClient.getCode({ address });
    if (code && code !== '0x') throw new Error(`${key}: ${address} already has code; someone deployed there first`);
    const hash = await deployer.writeContract({
      address: factory.address, abi: factory.mode === 'createx' ? CREATEX_ABI : LOCAL_ABI, functionName: factory.mode === 'createx' ? 'deployCreate2' : 'deploy',
      args: [salt, initCode], account: deployer.account, chain: deployer.chain,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (receipt.status !== 'success') throw new Error(`${key} deployment reverted`);
    const deployed = await publicClient.getCode({ address });
    if (!deployed || deployed === '0x') throw new Error(`${key}: no code at the mined address ${address}`);
    if (create2Address(factory.address, effectiveSalt(factory.mode, me, chainId, salt), initCodeHash) !== address) throw new Error(`${key}: address does not reproduce`);
    record.contracts[key] = { name, address, args: a, tx: hash, block: receipt.blockNumber, gasUsed: receipt.gasUsed, salt, initCodeHash } as any;
    save(record);
    log(`  + ${key.padEnd(16)} ${address}  gas ${receipt.gasUsed}  mined ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    handles[key] = await viem.getContractAt(name, address);
    return handles[key];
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
  const rows = genesisRowsV5(cfg);

  const genesis = await contract('genesis', 'Genesis', () => [rows.map((r) => r.label), rows.map((r) => r.amount), SUPPLY, me]);
  const token = await contract('token', 'TestDRIVE', () => [genesis.address]);
  const usdc = await contract('usdc', 'TestUSDC', () => []);
  const timelock = await contract('timelock', 'DriveTimelock', () => [BigInt(t.timelockDelay), [], [zeroAddress], me]);
  const timelockHigh = await contract('timelockHigh', 'DriveTimelock', () => [BigInt(t.highRiskExtraDelay), [timelock.address], [zeroAddress], me]);
  const staking = await contract('staking', cfg.stakingContract, () => [
    token.address, timelock.address, timelock.address, [usdc.address, token.address], cfg.staking.bounds,
    cfg.staking.unstakeDelay, cfg.staking.nodeBond, cfg.staking.evaluatorBond, me,
  ]);
  const governor = await contract('governor', 'DriveGovernor', () => [
    staking.address, timelock.address, t.votingDelay, t.votingPeriod, b.proposalThreshold, b.quorumBps, guardian,
  ]);
  await step('timelock.proposer=governor', () => timelock.write.grantRole([ROLE.proposer, governor.address], as));
  await step('timelock.canceller=governor', () => timelock.write.grantRole([ROLE.canceller, governor.address], as));
  await step('timelockHigh.canceller=guardian', () => timelockHigh.write.grantRole([ROLE.canceller, guardian], as));

  let registryAnchor: any = null;
  if (b.registry) {
    const fx = JSON.parse(readFileSync(new URL(`../../${b.registry.fixture}`, import.meta.url), 'utf8')) as { vkHash: Hex; committeeHash: Hex };
    registryAnchor = await contract('registryAnchor', 'RegistryAnchor', () => [fx.vkHash, fx.committeeHash, b.evaluators, b.threshold, b.registry!.publisherThreshold, me]);
    for (const [i, p] of b.registry.publishers.entries()) await step(`registryAnchor.publisher${i}`, () => registryAnchor.write.setPublisher([p, true], as));
  }

  const feeVault = await contract('feeVault', 'FeeVault', () => [timelock.address, timelock.address, staking.address, cfg.feeSplit]);
  const feeRouter = await contract('feeRouter', 'FeeRouter', () => [feeVault.address]);

  const mining = (reserve: bigint, baseline: bigint) => [
    token.address, emissionTable(reserve), start, BigInt(t.miningChallengeWindow),
    timelockHigh.address, guardian, b.evaluators, b.threshold, registryAnchor ? registryAnchor.address : zeroAddress,
    staking.address, baseline,
  ];
  const utilityMining = await contract('utilityMining', 'MiningVaultV4', () => mining(cfg.amounts.utilityMining, cfg.baselineBytes));
  const knowledgeMining = await contract('knowledgeMining', 'MiningVaultV4', () => mining(cfg.amounts.knowledgeMining, 0n));
  const devInfra = await contract('devInfra', 'ReserveVault', () => [
    token.address, cfg.amounts.devInfra, start, BigInt(t.devCliff), BigInt(t.devDuration), 0n, 0n, timelock.address,
  ]);
  const capBps = (b.treasuryPeriodCap * 10_000n) / b.amounts.treasury;
  const treasury = await contract('treasury', 'ReserveVault', () => [
    token.address, cfg.amounts.treasury, start, 0n, 0n, BigInt(t.treasuryPeriod), (cfg.amounts.treasury * capBps) / 10_000n, timelock.address,
  ]);
  const community = await contract('community', 'CommunityWaves', () => [
    token.address, cfg.amounts.community, start, BigInt(t.waveLength), BigInt(t.waveChallengeWindow), timelockHigh.address, b.communityPublisher, guardian,
  ]);
  const faucet = await contract('faucet', 'TestDriveFaucetV2', () => [token.address, cfg.faucet.drip, cfg.faucet.interval]);
  const vesting: any[] = [];
  for (const [i, r] of cfg.earlyContributors.entries()) {
    vesting.push(await contract(`vesting${i}`, 'ContributorVesting', () => [r.beneficiary, start, BigInt(t.ecDuration), BigInt(t.ecCliff)]));
  }
  const byKey: Record<string, Address> = {
    utilityMining: utilityMining.address, knowledgeMining: knowledgeMining.address, community: community.address, faucet: faucet.address,
    liquidity: guardian, treasury: treasury.address, devInfra: devInfra.address,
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
    devInfra, treasury, community, faucet, vesting, drand, escrow, registry, guardian,
  };
}
export type SuiteV5 = Awaited<ReturnType<typeof deploySuiteV5>>;

const eq = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b;

/** Reads the deployed v5 suite back: vanity addresses, balances, wiring, parameters, and that the deployer kept nothing. */
export async function checkSuiteV5(env: SuiteEnv, cfg: SuiteConfigV5, s: SuiteV5, record: DeploymentRecordV5): Promise<Check[]> {
  const out: Check[] = [];
  const me = getAddress(env.deployer.account.address);
  const b = cfg.base;
  const check = (name: string, got: unknown, want: unknown) => out.push({ name, ok: eq(got, want), detail: `${String(got)}${eq(got, want) ? '' : ` ≠ ${String(want)}`}` });
  const truth = (name: string, ok: boolean, detail = '') => out.push({ name, ok, detail });

  for (const [k, c] of Object.entries(record.contracts)) truth(`${k} at 0x${cfg.vanity.prefix}…${cfg.vanity.suffix}`, matches(c.address, cfg.vanity), c.address);

  check('token.totalSupply = 369,000,000e18', await s.token.read.totalSupply(), SUPPLY);
  check('genesis.done', await s.genesis.read.done(), true);
  check('genesis balance = 0', await s.token.read.balanceOf([s.genesis.address]), 0n);
  check('deployer balance = 0', await s.token.read.balanceOf([me]), 0n);
  const pools: [string, Address, bigint][] = [
    ['utilityMining', s.utilityMining.address, cfg.amounts.utilityMining], ['knowledgeMining', s.knowledgeMining.address, cfg.amounts.knowledgeMining],
    ['community', s.community.address, cfg.amounts.community], ['faucet', s.faucet.address, cfg.amounts.faucet],
    ['liquidity (guardian Safe)', s.guardian, cfg.amounts.liquidity], ['treasury', s.treasury.address, cfg.amounts.treasury],
    ['devInfra', s.devInfra.address, cfg.amounts.devInfra],
    ...cfg.earlyContributors.map((r, i) => [`vesting${i}`, s.vesting[i].address, r.amount] as [string, Address, bigint]),
  ];
  const fresh = !record.checkedAt;
  let sum = 0n;
  for (const [k, a, want] of pools) {
    const bal = await s.token.read.balanceOf([a]);
    sum += bal;
    if (fresh) check(`${k} balance`, bal, want);
  }
  if (fresh) check('Σ pool balances = supply', sum, SUPPLY);
  truth('pool addresses are distinct', new Set(pools.map(([, a]) => a.toLowerCase())).size === pools.length);

  check('staking.setup cleared', await s.staking.read.setup(), zeroAddress);
  check('staking.controller = timelock', await s.staking.read.controller(), s.timelock.address);
  check('staking: utility vault slashes', await s.staking.read.isSlasher([s.utilityMining.address]), true);
  check('staking: knowledge vault slashes', await s.staking.read.isSlasher([s.knowledgeMining.address]), true);
  check('staking: deployer does not slash', await s.staking.read.isSlasher([me]), false);
  check('governor.token = stDRIVE', await s.governor.read.token(), s.staking.address);
  check('governor.proposalGuardian = Safe', await s.governor.read.proposalGuardian(), s.guardian);
  check('governor.proposalThreshold', await s.governor.read.proposalThreshold(), cfg.proposalThreshold);
  if (cfg.stakingContract === 'LockStaking') {
    check('staking: exit fee 3.69%', await s.staking.read.EXIT_FEE_BPS(), 369n);
  }
  check(`feeVault split ${cfg.feeSplit.map((x) => Number(x) / 100).join('/')} (treasury/stakers/liquidity)`, [await s.feeVault.read.treasuryBps(), await s.feeVault.read.stakersBps(), await s.feeVault.read.liquidityBps()].join('/'), cfg.feeSplit.join('/'));
  for (const [k, v, reserve, baseline] of [['utilityMining', s.utilityMining, cfg.amounts.utilityMining, cfg.baselineBytes], ['knowledgeMining', s.knowledgeMining, cfg.amounts.knowledgeMining, 0n]] as const) {
    check(`${k}.admin = high-risk timelock`, await v.read.admin(), s.timelockHigh.address);
    check(`${k}.guardian = Safe`, await v.read.guardian(), s.guardian);
    check(`${k}.reserve`, await v.read.reserve(), reserve);
    check(`${k}.baseline0`, await v.read.baseline0(), baseline);
    check(`${k}: 369-year table ends at the reserve`, await v.read.cumulativeAt([369n]), reserve);
  }
  check('community.admin = high-risk timelock', await s.community.read.admin(), s.timelockHigh.address);
  check('community.waveCap = 3.69% of reserve', await s.community.read.waveCap(), (cfg.amounts.community * 369n) / 10_000n);
  check('faucet.amount', await s.faucet.read.amount(), cfg.faucet.drip);
  check('faucet.interval', await s.faucet.read.interval(), cfg.faucet.interval);
  for (const [i, r] of cfg.earlyContributors.entries()) check(`vesting${i}.owner = beneficiary`, await s.vesting[i].read.owner(), r.beneficiary);
  for (const [name, c] of [['timelock', s.timelock], ['timelockHigh', s.timelockHigh]] as const) {
    check(`${name}: deployer is not admin`, await c.read.hasRole([ROLE.admin, me]), false);
    check(`${name}: deployer does not propose`, await c.read.hasRole([ROLE.proposer, me]), false);
  }
  check('timelockHigh: Safe cancels', await s.timelockHigh.read.hasRole([ROLE.canceller, s.guardian]), true);
  // Fees and market, read back as checkSuiteV4 does: a miswired escrow would divert every protocol
  // fee, and a registry with the wrong token, stake, slash or unbonding would govern the market wrong.
  check('feeRouter.feeVault', await s.feeRouter.read.feeVault(), s.feeVault.address);
  check('feeRouter.FEE_BPS', await s.feeRouter.read.FEE_BPS(), 369n);
  check('escrow.FEE_VAULT', await s.escrow.read.FEE_VAULT(), s.feeVault.address);
  check('escrow.BLOCK_SECONDS', await s.escrow.read.BLOCK_SECONDS(), b.market.drandBlockSeconds);
  check('escrow.DRAND', await s.escrow.read.DRAND(), s.drand ? s.drand.address : zeroAddress);
  check('registry.TOKEN', await s.registry.read.TOKEN(), s.usdc.address);
  check('registry.ESCROW', await s.registry.read.ESCROW(), s.escrow.address);
  check('registry.MIN_STAKE', await s.registry.read.MIN_STAKE(), b.market.minStake);
  check('registry.SLASH_BPS', await s.registry.read.SLASH_BPS(), b.market.slashBps);
  check('registry.UNBONDING_SECONDS', await s.registry.read.UNBONDING_SECONDS(), BigInt(b.t.unbondingSeconds));
  check('staking.drive', await s.staking.read.drive(), s.token.address);
  check('staking.treasury = timelock', await s.staking.read.treasury(), s.timelock.address);
  check('staking.nodeBond', await s.staking.read.nodeBond(), cfg.staking.nodeBond);
  check('staking.evaluatorBond', await s.staking.read.evaluatorBond(), cfg.staking.evaluatorBond);
  check('staking.unstakeDelay', await s.staking.read.unstakeDelay(), cfg.staking.unstakeDelay);
  check('staking: USDC and DRIVE are reward tokens', [await s.staking.read.isRewardToken([s.usdc.address]), await s.staking.read.isRewardToken([s.token.address])].join('/'), 'true/true');
  return out;
}
