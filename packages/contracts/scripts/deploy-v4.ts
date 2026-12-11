/**
 * Deploys the v4 DRIVE economy as a
 * fresh suite beside v3. It writes only deployments/<chainId>-v4*.json and refuses any other record name, so the live
 * v3 record is never touched. Re-running resumes from the record.
 *
 *   DEPLOYMENT_NAME=84532-v4 BASE_DEPLOYER_KEY=… BASE_SEPOLIA_RPC_URL=… \
 *     npx hardhat run scripts/deploy-v4.ts --network baseSepolia
 *
 * Local rehearsal (in-process chain, nothing written; evaluators and roles are local accounts):
 *
 *   DEPLOY_LOCAL=1 npx hardhat run scripts/deploy-v4.ts
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { network } from 'hardhat';
import { formatEther, getAddress } from 'viem';
import { parse, stringify } from './lib/config.ts';
import { loadSuiteConfigV4 } from './lib/configV4.ts';
import { type DeploymentRecord } from './lib/suite.ts';
import { checkSuiteV4, deploySuiteV4, newRecordV4 } from './lib/suiteV4.ts';

const { viem, networkName } = await network.create();
const publicClient = await viem.getPublicClient();
const wallets = await viem.getWalletClients();
const deployer = wallets[0];
if (!deployer) { console.error('no deployer account'); process.exit(2); }
const chainId = await publicClient.getChainId();
if (chainId === 1 || chainId === 8453) { console.error('refusing: this is the TESTNET suite (Test DRIVE); it never deploys to a mainnet'); process.exit(2); }

const local = process.env.DEPLOY_LOCAL === '1';
if (local && chainId !== 31337) { console.error(`DEPLOY_LOCAL is a rehearsal on the local Hardhat chain (31337), not chain ${chainId}; refusing to deploy the v4 testnet suite there`); process.exit(2); }
const roles = local
  ? { guardian: getAddress(wallets[1]!.account.address), communityPublisher: getAddress(wallets[1]!.account.address), evaluators: wallets.slice(2, 5).map((w) => getAddress(w.account.address)), threshold: 2 }
  : undefined;
const cfg = loadSuiteConfigV4(local ? { chainId, roles, registry: null, earlyContributors: [{ beneficiary: getAddress(wallets[5]!.account.address), parts: 1 }] } : {});
if (!local && chainId !== cfg.base.chainId) { console.error(`connected to chain ${chainId}; config is for ${cfg.base.chainId}`); process.exit(2); }
const me = getAddress(deployer.account.address);
if (!local && cfg.base.expectedDeployer && me !== cfg.base.expectedDeployer && process.env.DEPLOY_ANY_DEPLOYER !== '1') {
  console.error(`deployer ${me} is not the expected testnet deployer ${cfg.base.expectedDeployer}`);
  process.exit(2);
}

const recordName = process.env.DEPLOYMENT_NAME ?? `${chainId}-v4`;
if (!/^\d+-v4[\w-]*$/.test(recordName)) { console.error(`refusing record name "${recordName}": v4 writes only <chainId>-v4… records`); process.exit(2); }
const file = new URL(`../deployments/${recordName}.json`, import.meta.url);
const write = !local || process.env.DEPLOY_WRITE === '1';
let record: DeploymentRecord = write && existsSync(file) ? parse<DeploymentRecord>(readFileSync(file, 'utf8')) : newRecordV4(cfg, me);
if (write && existsSync(file)) console.log(`resuming deployments/${recordName}.json`);
const save = (r: DeploymentRecord): void => {
  record = r;
  if (!write) return;
  mkdirSync(new URL('../deployments/', import.meta.url), { recursive: true });
  writeFileSync(file, stringify(r) + '\n');
};

const balance = await publicClient.getBalance({ address: me });
console.log(`network ${networkName} (chain ${chainId})${local ? ' — LOCAL REHEARSAL, nothing is written' : ''}`);
console.log(`deployer ${me}, balance ${formatEther(balance)} ETH; timing ${cfg.base.timingProfile}; record ${recordName}`);
if (balance === 0n) { console.error('the deployer has no ETH'); process.exit(2); }

console.log('\ndeploying');
const suite = await deploySuiteV4({ viem, publicClient, deployer, log: (l) => console.log(l) }, cfg, record, save);

console.log('\nchecking the wiring on-chain');
const checks = await checkSuiteV4({ viem, publicClient, deployer }, cfg, suite, record);
for (const c of checks) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}${c.ok ? '' : `: ${c.detail}`}`);
const failed = checks.filter((c) => !c.ok);
if (failed.length === 0 && !record.checkedAt) { record.checkedAt = new Date().toISOString(); save(record); }

const gasTotal = Object.values(record.contracts).reduce((s, c) => s + (c.gasUsed ?? 0n), 0n) + Object.values(record.steps).reduce((s, x) => s + x.gasUsed, 0n);
console.log('\nsummary');
for (const [k, c] of Object.entries(record.contracts)) console.log(`  ${k.padEnd(16)} ${c.address}  ${c.name}`);
console.log(`  total gas ${gasTotal.toLocaleString('en-US')}; ${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length > 0) { console.error(`\n${failed.length} check(s) FAILED`); process.exit(1); }
