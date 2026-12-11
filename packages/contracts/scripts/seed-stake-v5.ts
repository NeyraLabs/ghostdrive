/**
 * Seeds suite v5's StakingVault with a stake that never leaves, which closes the first-staker accumulator overflow on the
 * deployed v5 without a redeploy. While nothing is staked, anyone can stake one wei, notify a reward over it and push
 * `accPerShare` so high that every bond-sized stake overflows: bonds and both mining vaults' payouts freeze for good.
 * Once at least one whole stDRIVE stays staked, that needs a reward of about 3·10^19 times the seed, far beyond any
 * supply (Test DRIVE: 369M; Test USDC: 10,000 per faucet call). Suites after v5 carry the fix in StakingVault itself
 * (MIN_SHARED_SUPPLY, mulDiv).
 *
 * The deployer takes one drip from the v5 faucet (36.9 Test DRIVE) when it holds less than the seed, approves and
 * stakes it. It never unstakes it. Idempotent: run again, it reports the seed and does nothing more.
 *
 *   DEPLOYMENT_NAME=84532-v5 npx hardhat run scripts/seed-stake-v5.ts --network baseSepolia
 *   (BASE_DEPLOYER_KEY from the Hardhat keystore or the environment; the deployer only needs a little ETH for gas)
 */
import { readFileSync } from 'node:fs';
import { network } from 'hardhat';
import { formatUnits, parseAbi, parseEther, type Address } from 'viem';
import { parse } from './lib/config.ts';

const SEED = parseEther('10');
const ERC20 = parseAbi(['function approve(address spender, uint256 amount) returns (bool)', 'function balanceOf(address) view returns (uint256)']);
const FAUCET = parseAbi(['function drip()', 'function amount() view returns (uint256)']);
const STAKING = parseAbi([
  'function stake(uint256 amount)',
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
]);

const { viem } = await network.create();
const publicClient = await viem.getPublicClient();
const [deployer] = await viem.getWalletClients();
if (!deployer) { console.error('no deployer account'); process.exit(2); }
const chainId = await publicClient.getChainId();
if (chainId === 1 || chainId === 8453) { console.error('refusing: testnet only'); process.exit(2); }
const recordName = process.env.DEPLOYMENT_NAME ?? `${chainId}-v5`;
const record = parse<{ contracts: Record<string, { address: Address }> }>(readFileSync(new URL(`../deployments/${recordName}.json`, import.meta.url), 'utf8'));
const drive = record.contracts.token!.address;
const staking = record.contracts.staking!.address;
const faucet = record.contracts.faucet!.address;
const me = deployer.account.address;
const wait = async (hash: `0x${string}`) => { const r = await publicClient.waitForTransactionReceipt({ hash }); if (r.status !== 'success') throw new Error(`tx ${hash} failed`); };

const supply = await publicClient.readContract({ address: staking, abi: STAKING, functionName: 'totalSupply' });
const mine = await publicClient.readContract({ address: staking, abi: STAKING, functionName: 'balanceOf', args: [me] });
console.log(`${recordName}: StakingVault ${staking}; staked in all ${formatUnits(supply, 18)} stDRIVE, by the deployer ${formatUnits(mine, 18)}`);
if (mine >= SEED) { console.log('the seed is in place; nothing to do'); process.exit(0); }
// Top up only what is missing: a partial stake (e.g. part of an earlier seed was unstaked) must
// not stake a second full seed on top of what the deployer already has staked.
const amount = SEED - mine;

let balance = await publicClient.readContract({ address: drive, abi: ERC20, functionName: 'balanceOf', args: [me] });
if (balance < amount) {
  console.log('the deployer takes one drip from the v5 faucet');
  await wait(await deployer.writeContract({ address: faucet, abi: FAUCET, functionName: 'drip' }));
  balance = await publicClient.readContract({ address: drive, abi: ERC20, functionName: 'balanceOf', args: [me] });
}
if (balance < amount) { console.error(`the deployer holds ${formatUnits(balance, 18)} Test DRIVE, under the ${formatUnits(amount, 18)} needed to top the seed up to ${formatUnits(SEED, 18)}`); process.exit(1); }
await wait(await deployer.writeContract({ address: drive, abi: ERC20, functionName: 'approve', args: [staking, amount] }));
await wait(await deployer.writeContract({ address: staking, abi: STAKING, functionName: 'stake', args: [amount] }));
const after = await publicClient.readContract({ address: staking, abi: STAKING, functionName: 'totalSupply' });
console.log(`seeded: ${formatUnits(amount, 18)} more DRIVE staked by the deployer, topping its stake up to the ${formatUnits(SEED, 18)} seed; staked in all ${formatUnits(after, 18)}. Never unstake it.`);
