/**
 * Keeper: makes every matured mining root final. MiningVault.finalize() is open to anyone, but nothing
 * called it, so a root could sit past its challenge window. This checks each MiningVault of
 * the deployment record and calls finalize() on a root whose window has passed, skipping paused vaults (the clock is
 * stopped there and finalize() would do nothing).
 *
 *   npx hardhat run scripts/keeper-finalize.ts --network baseSepolia            # dry run: what it would do
 *   SUBMIT=1 npx hardhat run scripts/keeper-finalize.ts --network baseSepolia   # send finalize() where due
 *
 * The sender pays only gas and gains nothing: any funded key works as the network's account (BASE_DEPLOYER_KEY in
 * hardhat.config.ts; for a keeper, a separate low-balance key). Run it from a timer
 * (cron or a systemd timer); nothing is installed for you.
 */
import { existsSync, readFileSync } from 'node:fs';
import { network } from 'hardhat';
import { getAddress } from 'viem';
import { parse } from './lib/config.ts';
import type { DeploymentRecord } from './lib/suite.ts';

const VAULTS = ['utilityMining', 'knowledgeMining'] as const;

const { viem, networkName } = await network.create();
const publicClient = await viem.getPublicClient();
const chainId = await publicClient.getChainId();
const recordFile = new URL(`../deployments/${chainId}.json`, import.meta.url);
if (!existsSync(recordFile)) { console.error(`no deployments/${chainId}.json`); process.exit(2); }
const record = parse<DeploymentRecord>(readFileSync(recordFile, 'utf8'));
const submit = process.env.SUBMIT === '1';
const now = BigInt((await publicClient.getBlock()).timestamp);
let due = 0;
let failures = 0;

for (const key of VAULTS) {
  // One vault failing (an RPC error, a finalize that reverts on send) must not stop the other vault from being
  // checked and finalized on this run; the failure is reported and the exit code says the run was not clean.
  try {
    const entry = record.contracts[key];
    if (!entry) continue;
    const vault = await viem.getContractAt('MiningVault', getAddress(entry.address));
    const [, , , epoch, finalAt] = await vault.read.pending();
    const paused = await vault.read.paused();
    const label = `${networkName} ${key} ${entry.address}`;
    if (finalAt === 0n) { console.log(`${label}: no pending root`); continue; }
    if (paused) { console.log(`${label}: epoch ${epoch} pending, vault paused (clock stopped)`); continue; }
    if (now < finalAt) { console.log(`${label}: epoch ${epoch} final in ${finalAt - now} s`); continue; }
    due++;
    if (!submit) { console.log(`${label}: epoch ${epoch} is due; dry run (SUBMIT=1 sends finalize())`); continue; }
    const hash = await vault.write.finalize();
    await publicClient.waitForTransactionReceipt({ hash });
    console.log(`${label}: epoch ${epoch} finalized in ${hash}`);
  } catch (err) {
    failures++;
    console.error(`${networkName} ${key}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
if (failures > 0) process.exit(1);
