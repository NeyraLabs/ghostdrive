/**
 * Deploys MiningVault for the DRIVE mining reserve. It does NOT move any DRIVE: funding is a separate transfer by the
 * wallet that holds the supply, after the deployment has been checked (docs/MINING.md).
 *
 *   MINING_VAULT=knowledge \                  # knowledge (3.69%, whole reserve in the first year from MINING_START)
 *                                              # or utility (69.30%, 369-year halving curve)
 *   MINING_RESERVE_DRIVE=13616100 \           # knowledge 13,616,100 or utility 255,717,000
 *   MINING_START=2027-01-01T00:00:00Z \          # knowledge: the day governance opens it, the year runs from here
 *   MINING_ADMIN=<DAO timelock> MINING_GUARDIAN=0x… MINING_EVALUATORS=0x…,0x…,0x… MINING_THRESHOLD=2 \
 *   npx hardhat run scripts/deploy-mining-vault.ts --network baseSepolia
 *
 * On Base Sepolia, set MINING_TOKEN to a test token; on Base it defaults to DRIVE.
 */
import { network } from 'hardhat';
import { getAddress, isAddress, zeroAddress, type Address } from 'viem';
import { emissionTable, firstYearTable, WEI } from '../../protocol/src/emission.ts';

const DRIVE_ON_BASE = '0x36963b6eb44f8e94907811cdfaaf5a7098ef8369';

const { viem, networkName } = await network.create();
const [deployer] = await viem.getWalletClients();
if (!deployer) { console.error('no deployer account: set BASE_DEPLOYER_KEY'); process.exit(2); }
const publicClient = await viem.getPublicClient();
const chainId = await publicClient.getChainId();

const need = (k: string): string => { const v = process.env[k]; if (!v) { console.error(`set ${k}`); process.exit(2); } return v; };
// The addresses are checked before anything deploys: a mistyped or zero MINING_ADMIN, MINING_GUARDIAN or
// evaluator, or a repeated evaluator, only reverted in the MiningVault constructor, in a paid deploy
// transaction, and the error named none of the variables. Refuse them here, naming the one at fault.
const addressEnv = (k: string, v: string): Address => {
  if (!isAddress(v.trim()) || getAddress(v.trim()) === zeroAddress) { console.error(`${k} must be a non-zero address`); process.exit(2); }
  return getAddress(v.trim());
};
const token = addressEnv('MINING_TOKEN', process.env.MINING_TOKEN ?? (chainId === 8453 ? DRIVE_ON_BASE : need('MINING_TOKEN')));
const reserve = BigInt(need('MINING_RESERVE_DRIVE')) * WEI;
const start = BigInt(Math.floor(Date.parse(need('MINING_START')) / 1000));
const admin = addressEnv('MINING_ADMIN', need('MINING_ADMIN')); // the DAO timelock; set at construction, before funding
const guardian = addressEnv('MINING_GUARDIAN', need('MINING_GUARDIAN'));
const evaluators = need('MINING_EVALUATORS').split(',').map((s) => addressEnv('MINING_EVALUATORS', s));
if (new Set(evaluators).size !== evaluators.length) { console.error('MINING_EVALUATORS has a repeated address'); process.exit(2); }
if (evaluators.length > 16) { console.error('MINING_EVALUATORS lists more than MiningVault\'s 16-evaluator committee'); process.exit(2); }
const threshold = BigInt(process.env.MINING_THRESHOLD ?? '2');
const window = BigInt(process.env.MINING_CHALLENGE_DAYS ?? '7') * 86_400n;
if (Number.isNaN(Number(start))) { console.error('MINING_START is not a date'); process.exit(2); }

const kind = need('MINING_VAULT');
if (kind !== 'knowledge' && kind !== 'utility') { console.error('MINING_VAULT is knowledge or utility'); process.exit(2); }
const table = kind === 'knowledge' ? firstYearTable(reserve) : emissionTable(reserve);
console.log(`network ${networkName} (chain ${chainId}), deployer ${deployer.account.address}`);
console.log(`token ${token}, reserve ${reserve / WEI} DRIVE, start ${new Date(Number(start) * 1000).toISOString()}`);
console.log(`${kind} vault: year 1 releases ${(table[1]! / WEI).toLocaleString('en-US')} DRIVE; ${evaluators.length} evaluators, ${threshold} must sign; challenge ${window / 86_400n} days`);

const vault = await viem.deployContract('MiningVault', [token, table as never, start, window, admin, guardian, evaluators, threshold, '0x0000000000000000000000000000000000000000']);
console.log(`\nMiningVault deployed at ${vault.address}`);
console.log(`reserve() → ${await vault.read.reserve()}  (must equal ${reserve})`);

console.log(`
Next (owner):
  1. Verify:   npx hardhat verify --network ${networkName} ${vault.address} …(same constructor arguments)
  2. Check admin() == ${admin} (the DAO timelock; nothing to hand over)
  3. Fund it:  transfer exactly ${reserve} wei of ${token} from the supply wallet to ${vault.address}
  4. Record address, block and date in docs/MINING.md.`);
