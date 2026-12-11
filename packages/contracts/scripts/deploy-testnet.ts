/**
 * Deploys the whole DRIVE economy to Base Sepolia in dependency order, records every contract and transaction in
 * deployments/<chainId>.json as it lands (re-running resumes; nothing is deployed twice), then reads everything back
 * from the chain and checks the wiring. Exit code 1 if any check fails.
 *
 *   npx hardhat keystore set BASE_SEPOLIA_RPC_URL
 *   npx hardhat keystore set BASE_DEPLOYER_KEY        # a fresh testnet-only wallet with Base Sepolia ETH
 *   npx hardhat run scripts/deploy-testnet.ts --network baseSepolia
 *
 * Both values may also come from the environment (Hardhat's configVariable reads env vars of the same name).
 * Rehearse locally first, against the in-process Hardhat chain (nothing is written to disk):
 *
 *   DEPLOY_LOCAL=1 npx hardhat run scripts/deploy-testnet.ts
 *
 * Options (env): ECONOMY_PROFILE=table7|mining-md, TIMING_PROFILE=rehearsal|paper, DEPLOY_ANY_DEPLOYER=1 (skip the
 * expected-deployer check in config/testnet.json), DEPLOYMENT_NAME=<name> (record file deployments/<name>.json; a
 * different name deploys a fresh suite beside the recorded one).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { network } from 'hardhat';
import { formatEther, getAddress } from 'viem';
import { loadSuiteConfig, parse, stringify } from './lib/config.ts';
import { checkSuite, deploySuite, newRecord, type DeploymentRecord } from './lib/suite.ts';

const { viem, networkName } = await network.create();
const publicClient = await viem.getPublicClient();
const [deployer] = await viem.getWalletClients();
if (!deployer) { console.error('no deployer account: set BASE_DEPLOYER_KEY (npx hardhat keystore set BASE_DEPLOYER_KEY)'); process.exit(2); }
const chainId = await publicClient.getChainId();
if (chainId === 1 || chainId === 8453) { console.error('refusing: this is the TESTNET suite (Test DRIVE); it never deploys to a mainnet'); process.exit(2); }

const local = process.env.DEPLOY_LOCAL === '1';
if (local && chainId !== 31337) { console.error(`DEPLOY_LOCAL is a rehearsal on the local Hardhat chain (31337), not chain ${chainId}; refusing to deploy the testnet suite there`); process.exit(2); }
const base = loadSuiteConfig();
if (!local && chainId !== base.chainId) { console.error(`connected to chain ${chainId}; config/testnet.json is for ${base.chainId} (use DEPLOY_LOCAL=1 for a local rehearsal)`); process.exit(2); }
const cfg = local ? loadSuiteConfig({ chainId }) : base;
const me = getAddress(deployer.account.address);
if (!local && cfg.expectedDeployer && me !== cfg.expectedDeployer && process.env.DEPLOY_ANY_DEPLOYER !== '1') {
  console.error(`deployer ${me} is not the expected testnet deployer ${cfg.expectedDeployer} (config/testnet.json); set DEPLOY_ANY_DEPLOYER=1 to override`);
  process.exit(2);
}

// DEPLOYMENT_NAME=84532-v3 writes a new record beside the old one (a second suite never resumes the first).
const recordName = process.env.DEPLOYMENT_NAME ?? String(chainId);
const file = new URL(`../deployments/${recordName}.json`, import.meta.url);
let record: DeploymentRecord;
if ((!local || process.env.DEPLOY_WRITE === '1') && existsSync(file)) {
  record = parse<DeploymentRecord>(readFileSync(file, 'utf8'));
  console.log(`resuming the deployment recorded in deployments/${recordName}.json`);
} else {
  record = newRecord(cfg, me);
}
const write = !local || process.env.DEPLOY_WRITE === '1'; // DEPLOY_WRITE=1: keep a local record (e.g. --network localhost)
const save = (r: DeploymentRecord): void => {
  if (!write) return;
  mkdirSync(new URL('../deployments/', import.meta.url), { recursive: true });
  writeFileSync(file, stringify(r) + '\n');
};

const balance = await publicClient.getBalance({ address: me });
console.log(`network ${networkName} (chain ${chainId})${local ? ' — LOCAL REHEARSAL, nothing is written' : ''}`);
console.log(`deployer ${me}, balance ${formatEther(balance)} ETH`);
console.log(`economy profile ${cfg.profile}, timing ${cfg.timingProfile}, market token ${cfg.market.token}, drand ${cfg.market.drandBlockSeconds > 0n ? 'on' : 'off'}`);
console.log(`guardian ${cfg.guardian}; evaluators ${cfg.evaluators.join(', ')} (${cfg.threshold} must sign)`);
if (balance === 0n) { console.error('the deployer has no ETH: fund it from a Base Sepolia faucet first'); process.exit(2); }

console.log('\ndeploying');
const suite = await deploySuite({ viem, publicClient, deployer, log: (l) => console.log(l) }, cfg, record, save);

console.log('\nchecking the wiring on-chain');
const checks = await checkSuite({ viem, publicClient, deployer }, cfg, suite, record);
for (const c of checks) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}${c.ok ? '' : `: ${c.detail}`}`);
const failed = checks.filter((c) => !c.ok);
if (failed.length === 0 && !record.checkedAt) { record.checkedAt = new Date().toISOString(); save(record); }

const gasTotal = Object.values(record.contracts).reduce((s, c) => s + (c.gasUsed ?? 0n), 0n) + Object.values(record.steps).reduce((s, x) => s + x.gasUsed, 0n);
console.log('\nsummary');
for (const [k, c] of Object.entries(record.contracts)) console.log(`  ${k.padEnd(16)} ${c.address}  ${c.name}`);
console.log(`  start of every schedule: ${new Date(Number(record.start) * 1000).toISOString()}`);
console.log(`  total gas ${gasTotal.toLocaleString('en-US')}; ${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length > 0) { console.error(`\n${failed.length} check(s) FAILED`); process.exit(1); }
if (!local) {
  console.log(`
next
  1. Verify sources:  npx hardhat run scripts/verify-testnet.ts --network ${networkName}
  2. Commit deployments/${recordName}.json (public addresses and transactions only).
  3. Try the flows against the deployed contracts.`);
}
