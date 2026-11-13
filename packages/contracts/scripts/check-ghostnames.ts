/**
 * Reads a deployed GhostNames from any machine, no wallet: is the address a GhostNames, and what does a name resolve
 * to. Use it after deploying and whenever an alias looks wrong in a client.
 *
 *   GHOST_NAMES_ADDRESS=0x… npx hardhat run scripts/check-ghostnames.ts --network base [-- alice]
 */
import { network } from 'hardhat';
import { getAddress, isAddress } from 'viem';

const address = process.env.GHOST_NAMES_ADDRESS ?? '';
if (!isAddress(address)) { console.error('set GHOST_NAMES_ADDRESS to the deployed contract address (docs/CHAIN.md)'); process.exit(2); }
const name = process.argv.slice(2).find((a) => /^[a-z][a-z0-9_]{2,31}$/.test(a)) ?? 'ghostdrive';

const { viem, networkName } = await network.create();
const names = await viem.getContractAt('GhostNames', getAddress(address));
const valid = await names.read.isValidName([name]);
const free = await names.read.available([name]);
console.log(`${networkName}: GhostNames at ${address}`);
console.log(`"${name}": valid ${valid}, available ${free}`);
if (!free) {
  const r = await names.read.resolve([name]);
  console.log(`  ghostId ${r.ghostId}\n  owner   ${r.owner}\n  record  ${r.recordHash}\n  updated ${new Date(Number(r.updated) * 1000).toISOString()}`);
}
