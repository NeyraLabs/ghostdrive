/**
 * Deploys TestDriveFaucetV2 (claims signed by the wallet, gas paid by the relay) next to a testnet suite and records
 * it as `faucetV2`. With FAUCET_FUND it also moves that much Test DRIVE from the deployer into the faucet.
 *
 *   DEPLOYMENT_NAME=84532-v3 BASE_DEPLOYER_KEY=… BASE_SEPOLIA_RPC_URL=https://base-sepolia-rpc.publicnode.com \
 *     FAUCET_FUND=369000 npx hardhat run scripts/deploy-faucet-v2.ts --network baseSepolia
 *
 * Env: FAUCET_DRIP (Test DRIVE per wallet per day, default 369), FAUCET_FUND (Test DRIVE to move in, default 0).
 * DEPLOY_LOCAL=1 rehearses on the in-process chain. Refuses any mainnet (the contract does too).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { network } from 'hardhat';
import { formatEther, parseEther } from 'viem';
import { parse, stringify } from './lib/config.ts';
import type { DeploymentRecord } from './lib/suite.ts';

const { viem, networkName } = await network.create();
const [deployer] = await viem.getWalletClients();
if (!deployer) { console.error('no deployer account: set BASE_DEPLOYER_KEY'); process.exit(2); }
const publicClient = await viem.getPublicClient();
const chainId = await publicClient.getChainId();
if (chainId === 1 || chainId === 8453) { console.error('the faucet is for testnets only'); process.exit(2); }
const local = process.env.DEPLOY_LOCAL === '1';

const file = new URL(`../deployments/${process.env.DEPLOYMENT_NAME ?? chainId}.json`, import.meta.url);
const record = local ? null : parse<DeploymentRecord>(readFileSync(file, 'utf8'));
const contracts = (record?.contracts ?? {}) as Record<string, { address: `0x${string}` } | undefined>;
if (!local && !contracts.token) { console.error('no token in the deployment record'); process.exit(2); }

const token = local ? (await viem.deployContract('MockToken')).address : contracts.token!.address;
const drip = parseEther(process.env.FAUCET_DRIP ?? '369');
const fund = parseEther(process.env.FAUCET_FUND ?? '0');
// A negative FAUCET_FUND would fall through the fund > 0n checks below and silently fund nothing, and a
// negative FAUCET_DRIP can never encode as the uint256 amount: refuse both before deploying or recording.
if (drip < 0n || fund < 0n) { console.error('FAUCET_DRIP and FAUCET_FUND must not be negative'); process.exit(2); }
console.log(`network ${networkName} (chain ${chainId})${local ? ' — LOCAL REHEARSAL' : ''}, deployer ${deployer.account.address}, token ${token}`);

let faucet = contracts.faucetV2?.address;
if (!faucet) {
  const args = [token, drip, 86_400] as const;
  const d = await viem.sendDeploymentTransaction('TestDriveFaucetV2', args as never);
  faucet = d.contract.address;
  const r = await publicClient.waitForTransactionReceipt({ hash: d.deploymentTransaction.hash });
  console.log(`TestDriveFaucetV2 at ${faucet} (gas ${r.gasUsed})`);
  if (record) {
    (record.contracts as Record<string, unknown>).faucetV2 = { name: 'TestDriveFaucetV2', address: faucet, args, tx: d.deploymentTransaction.hash, block: r.blockNumber, gasUsed: r.gasUsed };
    writeFileSync(file, stringify(record) + '\n');
  }
} else {
  console.log(`TestDriveFaucetV2 already at ${faucet}`);
}

const t = await viem.getContractAt('MockToken', token);
if (local && fund > 0n) await t.write.mint([deployer.account.address, fund]);
if (fund > 0n) {
  const have = await t.read.balanceOf([deployer.account.address]);
  if (have < fund) { console.error(`the deployer holds ${formatEther(have)} Test DRIVE, less than FAUCET_FUND ${formatEther(fund)}`); process.exit(1); }
  const hash = await t.write.transfer([faucet, fund]);
  await publicClient.waitForTransactionReceipt({ hash });
  console.log(`moved ${formatEther(fund)} Test DRIVE into the faucet (${hash})`);
}
const f = await viem.getContractAt('TestDriveFaucetV2', faucet);
console.log(`faucet holds ${formatEther(await t.read.balanceOf([faucet]))} Test DRIVE, ${formatEther(await f.read.amount())} per wallet per day`);
