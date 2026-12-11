/**
 * Deploys the v6 DRIVE testnet economy: suite v5 with LockStaking (terms
 * of 30/60/90/369 days), the fee split 30/50/20 (treasury/stakers/liquidity), a 36.9 stDRIVE proposal threshold and the
 * float for a tDRIVE/USDC pool. A fresh suite: every contract through CreateX at a 0x369…369 address, the guardian the
 * v5 Safe (scripts/create-safe-v5.ts). It writes only deployments/<chainId>-v6*.json and resumes from the record.
 *
 *   GUARDIAN_SAFE=0x369…369 DEPLOYMENT_NAME=84532-v6 npx hardhat run scripts/deploy-v6.ts --network baseSepolia
 *   (BASE_DEPLOYER_KEY from the Hardhat keystore; then SUITE=v6 scripts/seed-pool-v5.ts seeds the pool from the Safe)
 *
 * Local rehearsal (in-process chain, nothing written; a plain CREATE2 factory, three-nibble pattern, local roles):
 *
 *   DEPLOY_LOCAL=1 npx hardhat run scripts/deploy-v6.ts
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { artifacts, network } from 'hardhat';
import { formatEther, getAddress, isAddress } from 'viem';
import { parse, stringify } from './lib/config.ts';
import { loadSuiteConfigV6 } from './lib/configV5.ts';
import { checkSuiteV5, deploySuiteV5, newRecordV5, type DeploymentRecordV5 } from './lib/suiteV5.ts';
import { matches } from './lib/vanity.ts';

const { viem, networkName } = await network.create();
const publicClient = await viem.getPublicClient();
const wallets = await viem.getWalletClients();
const deployer = wallets[0];
if (!deployer) { console.error('no deployer account'); process.exit(2); }
const chainId = await publicClient.getChainId();
if (chainId === 1 || chainId === 8453) { console.error('refusing: this is the TESTNET suite (Test DRIVE); it never deploys to a mainnet'); process.exit(2); }

const local = process.env.DEPLOY_LOCAL === '1';
const me = getAddress(deployer.account.address);
const roles = local
  ? { guardian: getAddress(wallets[1]!.account.address), communityPublisher: getAddress(wallets[1]!.account.address), evaluators: wallets.slice(2, 5).map((w) => getAddress(w.account.address)), threshold: 2 }
  : undefined;
const loaded = loadSuiteConfigV6(local ? { chainId, roles, registry: null, earlyContributors: [{ beneficiary: getAddress(wallets[5]!.account.address), parts: 1 }] } : {});
const cfg = local ? { ...loaded, vanity: { prefix: '369', suffix: '' } } : loaded;
if (!local && chainId !== cfg.base.chainId) { console.error(`connected to chain ${chainId}; config is for ${cfg.base.chainId}`); process.exit(2); }
if (!local && cfg.base.expectedDeployer && me !== cfg.base.expectedDeployer && process.env.DEPLOY_ANY_DEPLOYER !== '1') {
  console.error(`deployer ${me} is not the expected testnet deployer ${cfg.base.expectedDeployer}`);
  process.exit(2);
}

// The guardian: the Safe (owner + four signers, 3 of 5). It must exist, be a contract and sit at a vanity address.
const guardianEnv = process.env.GUARDIAN_SAFE ?? '';
const guardian = local ? cfg.base.guardian : (isAddress(guardianEnv) ? getAddress(guardianEnv) : null);
if (!guardian) { console.error('set GUARDIAN_SAFE to the Safe made by scripts/create-safe-v5.ts'); process.exit(2); }
if (!local) {
  const code = await publicClient.getCode({ address: guardian });
  if (!code || code === '0x') { console.error(`GUARDIAN_SAFE ${guardian} has no code: create the Safe first`); process.exit(2); }
  if (!matches(guardian, cfg.vanity)) { console.error(`GUARDIAN_SAFE ${guardian} is not at a 0x${cfg.vanity.prefix}…${cfg.vanity.suffix} address`); process.exit(2); }
  const cx = await publicClient.getCode({ address: cfg.createX });
  if (!cx || cx === '0x') { console.error(`no CreateX at ${cfg.createX} on chain ${chainId}`); process.exit(2); }
}

const factory = local
  ? { mode: 'raw' as const, address: (await viem.deployContract('Create2Deployer')).address }
  : { mode: 'createx' as const, address: cfg.createX };

const recordName = process.env.DEPLOYMENT_NAME ?? `${chainId}-v6`;
if (!/^\d+-v6[\w-]*$/.test(recordName)) { console.error(`refusing record name "${recordName}": v6 writes only <chainId>-v6… records`); process.exit(2); }
const file = new URL(`../deployments/${recordName}.json`, import.meta.url);
const write = !local || process.env.DEPLOY_WRITE === '1';
let record: DeploymentRecordV5 = write && existsSync(file) ? parse<DeploymentRecordV5>(readFileSync(file, 'utf8')) : newRecordV5(cfg, me, factory, guardian);
if (write && existsSync(file)) console.log(`resuming deployments/${recordName}.json`);
// The record's guardian is the one the suite deploys with (liquidity, governance), while GUARDIAN_SAFE is only
// checked and logged above: a re-run naming a different Safe must stop, not silently keep the recorded one.
if (!record.guardian || !isAddress(record.guardian) || getAddress(record.guardian) !== guardian) {
  console.error(`deployments/${recordName}.json belongs to guardian ${record.guardian}, not GUARDIAN_SAFE ${guardian}; start a new record for a new Safe`);
  process.exit(2);
}
const save = (r: DeploymentRecordV5): void => {
  record = r;
  if (!write) return;
  mkdirSync(new URL('../deployments/', import.meta.url), { recursive: true });
  writeFileSync(file, stringify(r) + '\n');
};

const balance = await publicClient.getBalance({ address: me });
console.log(`network ${networkName} (chain ${chainId})${local ? ' — LOCAL REHEARSAL, nothing is written' : ''}`);
console.log(`deployer ${me}, balance ${formatEther(balance)} ETH; timing ${cfg.base.timingProfile}; guardian ${guardian}; record ${recordName}`);
console.log(`vanity 0x${cfg.vanity.prefix}…${cfg.vanity.suffix} through ${factory.mode === 'createx' ? 'CreateX' : 'a local CREATE2 factory'} ${factory.address}`);
if (balance === 0n) { console.error('the deployer has no ETH'); process.exit(2); }

console.log('\ndeploying');
const suite = await deploySuiteV5({ viem, publicClient, deployer, artifacts, log: (l) => console.log(l) }, cfg, record, save);

console.log('\nchecking the wiring on-chain');
const checks = await checkSuiteV5({ viem, publicClient, deployer }, cfg, suite, record);
for (const c of checks) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}${c.ok ? '' : `: ${c.detail}`}`);
const failed = checks.filter((c) => !c.ok);
if (failed.length === 0 && !record.checkedAt) { record.checkedAt = new Date().toISOString(); save(record); }

const gasTotal = Object.values(record.contracts).reduce((s, c) => s + (c.gasUsed ?? 0n), 0n) + Object.values(record.steps).reduce((s, x) => s + x.gasUsed, 0n);
console.log('\nsummary');
for (const [k, c] of Object.entries(record.contracts)) console.log(`  ${k.padEnd(16)} ${c.address}  ${c.name}`);
console.log(`  total gas ${gasTotal.toLocaleString('en-US')}; ${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length > 0) { console.error(`\n${failed.length} check(s) FAILED`); process.exit(1); }
