/**
 * Deploys RepairVault next to a suite's StorageEscrow and records it beside the suite's deployment record, so the owner
 * node can fund repair budgets for its pins (`ghostdrive repair on`). The vault has no owner and
 * no upgrade path; its only constructor argument is the escrow it opens repair deals on.
 *
 *   DEPLOYMENT_NAME=84532-v6 npx hardhat run scripts/deploy-repair-vault.ts --network baseSepolia
 *
 * Needs BASE_SEPOLIA_RPC_URL (or BASE_RPC_URL) and BASE_DEPLOYER_KEY with a little ETH for the fee. Refuses to deploy
 * twice for one suite: the record deployments/<name>-repair.json is written once.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { network } from 'hardhat';

const name = process.env.DEPLOYMENT_NAME ?? '84532-v6';
const suitePath = new URL(`../deployments/${name}.json`, import.meta.url);
const recordPath = new URL(`../deployments/${name}-repair.json`, import.meta.url);
if (existsSync(recordPath)) { console.error(`already deployed for ${name}: ${JSON.parse(readFileSync(recordPath, 'utf8')).repairVault}`); process.exit(2); }
const suite = JSON.parse(readFileSync(suitePath, 'utf8')) as { chainId?: number; contracts: Record<string, { address: `0x${string}` }> };
const escrow = suite.contracts.escrow?.address;
if (!escrow) { console.error(`no escrow in deployments/${name}.json`); process.exit(2); }

const { viem, networkName } = await network.create();
const [deployer] = await viem.getWalletClients();
if (!deployer) { console.error('no deployer account: set BASE_DEPLOYER_KEY'); process.exit(2); }
const publicClient = await viem.getPublicClient();
const chainId = await publicClient.getChainId();
console.log(`network ${networkName} (chain ${chainId}), deployer ${deployer.account.address}, escrow ${escrow} (${name})`);
// The suite record is chain-specific: deploying on another network would bind the vault to that chain's
// escrow address and write a write-once repair record for the wrong chain. Refuse before deploying.
if (suite.chainId !== undefined && chainId !== suite.chainId) { console.error(`chain mismatch: connected to ${chainId}, deployments/${name}.json is chain ${suite.chainId}`); process.exit(2); }
const escrowCode = await publicClient.getCode({ address: escrow });
if (!escrowCode || escrowCode === '0x') { console.error(`no code at escrow ${escrow} on chain ${chainId}`); process.exit(2); }

const vault = await viem.deployContract('RepairVault', [escrow]);
const block = await publicClient.getBlockNumber();
// a read proves the address answers and is bound to the right escrow before anyone writes it anywhere
const bound = await vault.read.ESCROW();
if (bound.toLowerCase() !== escrow.toLowerCase()) { console.error(`bound to ${bound}, expected ${escrow}`); process.exit(1); }
writeFileSync(recordPath, `${JSON.stringify({ chainId, suite: name, escrow, repairVault: vault.address, deployBlock: Number(block), deployedAt: new Date().toISOString() }, null, 2)}\n`);
console.log(`RepairVault ${vault.address} (block ${block}), bound to escrow ${bound}; recorded in deployments/${name}-repair.json`);
console.log(`Owner node: ghostdrive owner setup ... --repair-vault ${vault.address}`);
