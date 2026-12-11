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
import { emissionTable, firstYearTable, WEI } from '../../protocol/src/emission.ts';

const DRIVE_ON_BASE = '0x36963b6eb44f8e94907811cdfaaf5a7098ef8369';

const { viem, networkName } = await network.create();
const [deployer] = await viem.getWalletClients();
if (!deployer) { console.error('no deployer account: set BASE_DEPLOYER_KEY'); process.exit(2); }
const publicClient = await viem.getPublicClient();
const chainId = await publicClient.getChainId();

const need = (k: string): string => { const v = process.env[k]; if (!v) { console.error(`set ${k}`); process.exit(2); } return v; };
const token = (process.env.MINING_TOKEN ?? (chainId === 8453 ? DRIVE_ON_BASE : need('MINING_TOKEN'))) as `0x${string}`;
const reserve = BigInt(need('MINING_RESERVE_DRIVE')) * WEI;
const startMs = Date.parse(need('MINING_START'));
if (Number.isNaN(startMs)) { console.error('MINING_START is not a date'); process.exit(2); }
const start = BigInt(Math.floor(startMs / 1000));
const admin = need('MINING_ADMIN') as `0x${string}`; // the DAO timelock; set at construction, before funding
const guardian = need('MINING_GUARDIAN') as `0x${string}`;
const evaluators = need('MINING_EVALUATORS').split(',').map((s) => s.trim() as `0x${string}`);
const threshold = BigInt(process.env.MINING_THRESHOLD ?? '2');
const window = BigInt(process.env.MINING_CHALLENGE_DAYS ?? '7') * 86_400n;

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
