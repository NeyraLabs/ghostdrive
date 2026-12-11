/**
 * Creates the v5 guardian: a Safe v1.4.1 (L2) on Base Sepolia, owned by the owner's wallet and four signer keys,
 * threshold 3 (config/v5.json), at a 0x369…369 address. The saltNonce is mined so the proxy lands there; before
 * sending, the call is simulated and must return that same address. Writes deployments/<chainId>-v5-safe.json.
 *
 *   SAFE_OWNERS=0xOwner,0xNode1,0xNode2,0xNode3,0xNode4 BASE_DEPLOYER_KEY=… BASE_SEPOLIA_RPC_URL=… \
 *     npx hardhat run scripts/create-safe-v5.ts --network baseSepolia
 *
 * DRY_RUN=1 (or true/yes) mines and simulates only: no transaction, and the deployment record is not written. Each signer key is made on its signer's own machine and never leaves it; only
 * the addresses come here.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { network } from 'hardhat';
import { concat, encodeFunctionData, getAddress, isAddress, keccak256, pad, parseAbi, zeroAddress, type Address, type Hex } from 'viem';
import { stringify } from './lib/config.ts';
import { loadSuiteConfigV5 } from './lib/configV5.ts';
import { create2Address, effectiveSalt, matches, mineSalt } from './lib/vanity.ts';

const SAFE_ABI = parseAbi([
  'function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function VERSION() view returns (string)',
]);
const FACTORY_ABI = parseAbi([
  'function proxyCreationCode() view returns (bytes)',
  'function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)',
]);

// Parse DRY_RUN before anything can send: only an explicit off value runs live, so a spelling
// like DRY_RUN=true (or a typo) can never fall through to creating the Safe for real.
const dryRunRaw = (process.env.DRY_RUN ?? '').trim().toLowerCase();
if (!['', '0', 'false', 'no', '1', 'true', 'yes'].includes(dryRunRaw)) { console.error('DRY_RUN must be 1/true/yes for a dry run, or 0/false/no (or unset) to create the Safe'); process.exit(2); }
const dryRun = ['1', 'true', 'yes'].includes(dryRunRaw);

const { viem } = await network.create();
const publicClient = await viem.getPublicClient();
const [deployer] = await viem.getWalletClients();
if (!deployer) { console.error('no deployer account'); process.exit(2); }
const chainId = await publicClient.getChainId();
if (chainId === 1 || chainId === 8453) { console.error('refusing: testnet only'); process.exit(2); }
const cfg = loadSuiteConfigV5();
if (chainId !== cfg.base.chainId) { console.error(`connected to chain ${chainId}; config is for ${cfg.base.chainId}`); process.exit(2); }

const owners = (process.env.SAFE_OWNERS ?? '').split(',').map((a) => a.trim()).filter(Boolean);
if (owners.length < cfg.safe.threshold || owners.some((a) => !isAddress(a))) { console.error(`SAFE_OWNERS must list at least ${cfg.safe.threshold} addresses`); process.exit(2); }
const ownerList = owners.map((a) => getAddress(a));
if (new Set(ownerList).size !== ownerList.length) { console.error('SAFE_OWNERS has a repeated address'); process.exit(2); }
for (const a of [cfg.safe.singletonL2, cfg.safe.proxyFactory, cfg.safe.fallbackHandler]) {
  const code = await publicClient.getCode({ address: a });
  if (!code || code === '0x') { console.error(`no Safe contract at ${a} on chain ${chainId}`); process.exit(2); }
}

const initializer = encodeFunctionData({
  abi: SAFE_ABI, functionName: 'setup',
  args: [ownerList, BigInt(cfg.safe.threshold), zeroAddress, '0x', cfg.safe.fallbackHandler, zeroAddress, 0n, zeroAddress],
});
const creationCode = await publicClient.readContract({ address: cfg.safe.proxyFactory, abi: FACTORY_ABI, functionName: 'proxyCreationCode' }) as Hex;
const initCodeHash = keccak256(concat([creationCode, pad(cfg.safe.singletonL2, { size: 32 })]));
const initializerHash = keccak256(initializer);
const me = getAddress(deployer.account.address);

console.log(`Safe ${cfg.safe.threshold} of ${ownerList.length}: ${ownerList.join(', ')}`);
const t0 = Date.now();
// A re-run reuses the recorded saltNonce for the same owners and threshold, so it never makes a second Safe.
const recFile = new URL(`../deployments/${chainId}-v5-safe.json`, import.meta.url);
const rec = existsSync(recFile) ? JSON.parse(readFileSync(recFile, 'utf8')) as { owners?: string[]; threshold?: number; saltNonce?: string } : null;
const same = rec?.saltNonce && rec.threshold === cfg.safe.threshold && rec.owners?.length === ownerList.length
  && ownerList.every((o) => rec.owners!.some((r) => r.toLowerCase() === o.toLowerCase()));
const { salt, address } = same
  ? (() => { const salt = pad(`0x${BigInt(rec.saltNonce!).toString(16)}`, { size: 32 }); return { salt, address: create2Address(cfg.safe.proxyFactory, effectiveSalt('safe', me, chainId, salt, initializerHash), initCodeHash) }; })()
  : await mineSalt({ mode: 'safe', factory: cfg.safe.proxyFactory, sender: me, chainId, initCodeHash, initializerHash, target: cfg.vanity });
const saltNonce = BigInt(salt);
console.log(same ? `recorded saltNonce → ${address}` : `mined saltNonce in ${((Date.now() - t0) / 1000).toFixed(1)} s → ${address}`);
if (create2Address(cfg.safe.proxyFactory, effectiveSalt('safe', me, chainId, salt, initializerHash), initCodeHash) !== address || !matches(address, cfg.vanity)) throw new Error('address does not reproduce');

const existing = await publicClient.getCode({ address });
if (existing && existing !== '0x') {
  console.log(`a Safe already exists at ${address}`);
} else {
  const { result } = await publicClient.simulateContract({ address: cfg.safe.proxyFactory, abi: FACTORY_ABI, functionName: 'createProxyWithNonce', args: [cfg.safe.singletonL2, initializer, saltNonce], account: deployer.account });
  if (getAddress(result) !== address) throw new Error(`the factory would create ${result}, not ${address}`);
  console.log(`simulated: the factory creates ${result}`);
  if (dryRun) { console.log('dry run: nothing sent, deployment record not written'); process.exit(0); }
  const hash = await deployer.writeContract({ address: cfg.safe.proxyFactory, abi: FACTORY_ABI, functionName: 'createProxyWithNonce', args: [cfg.safe.singletonL2, initializer, saltNonce], account: deployer.account, chain: deployer.chain });
  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (receipt.status !== 'success') throw new Error('Safe creation reverted');
  console.log(`created in ${hash}`);
}

const gotOwners = (await publicClient.readContract({ address, abi: SAFE_ABI, functionName: 'getOwners' })) as Address[];
const gotThreshold = await publicClient.readContract({ address, abi: SAFE_ABI, functionName: 'getThreshold' });
const version = await publicClient.readContract({ address, abi: SAFE_ABI, functionName: 'VERSION' });
// compare lower-case: the same address can come back with another letter case
const got = new Set(gotOwners.map((o) => o.toLowerCase()));
const ok = gotThreshold === BigInt(cfg.safe.threshold) && gotOwners.length === ownerList.length && ownerList.every((o) => got.has(o.toLowerCase()));
console.log(`Safe ${version} at ${address}: threshold ${gotThreshold}, owners ${gotOwners.join(', ')} — ${ok ? 'ok' : 'MISMATCH'}`);
if (!ok) process.exit(1);
// An existing Safe reaches here even on a dry run; verifying it must not rewrite the record.
if (dryRun) { console.log('dry run: Safe verified, deployment record not written'); process.exit(0); }

const file = recFile;
mkdirSync(new URL('../deployments/', import.meta.url), { recursive: true });
const prev = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> : {};
writeFileSync(file, stringify({ ...prev, chainId, address, version, owners: ownerList, threshold: cfg.safe.threshold, singleton: cfg.safe.singletonL2, proxyFactory: cfg.safe.proxyFactory, saltNonce: saltNonce.toString(), createdBy: me }) + '\n');
console.log(`GUARDIAN_SAFE=${address}`);
