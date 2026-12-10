/**
 * Reads a deployed GhostNames from any machine, no wallet: is the address a GhostNames, and what does a name resolve
 * to. Use it after deploying and whenever an alias looks wrong in a client.
 *
 *   GHOST_NAMES_ADDRESS=0x… GHOST_NAME=alice npx hardhat run scripts/check-ghostnames.ts --network base
 *
 * The name travels in the environment, not argv: under `hardhat run` argv still holds the task name and its
 * options (`run … --network base`), and Hardhat rejects an extra positional such as `-- alice` before the
 * script starts. Standalone (`node scripts/check-ghostnames.ts -- alice`) the name may follow `--`.
 */
import { network } from 'hardhat';
import { getAddress, isAddress } from 'viem';

const address = process.env.GHOST_NAMES_ADDRESS ?? '';
if (!isAddress(address)) { console.error('set GHOST_NAMES_ADDRESS to the deployed contract address (docs/CHAIN.md)'); process.exit(2); }
const separator = process.argv.indexOf('--');
const positional = separator === -1 ? [] : process.argv.slice(separator + 1);
if (positional.length > 1) { console.error('pass at most one name, as GHOST_NAME=<name>'); process.exit(2); }
const name = process.env.GHOST_NAME ?? positional[0] ?? 'ghostdrive';
if (!/^[a-z][a-z0-9_]{2,31}$/.test(name)) { console.error(`"${name}" is not a valid GhostNames name (3-32 chars of [a-z0-9_], starting with a letter)`); process.exit(2); }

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
