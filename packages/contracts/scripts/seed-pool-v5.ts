/**
 * Seeds the v5 pool from the guardian Safe in ONE Safe transaction (MultiSendCallOnly, delegatecall): approve the
 * position manager, create and initialise tDRIVE/WETH at the start price, mint a tDRIVE-only position for the Safe.
 * The mint's minimums make it revert if anyone initialised the pool at another price first (at a higher price the
 * position would need WETH it does not send; at a lower one it is still sold only from our range up).
 *
 *   SEED_STEP=propose  writes deployments/<chainId>-v5-pool-tx.json: the SafeTx, its EIP-712 data and safeTxHash.
 *                      Each owner signs that hash (any EIP-712 wallet or signer tool).
 *   SEED_STEP=execute  SIGNATURES=sigs.json (array of { signer, signature }): checks each against the Safe's owners,
 *                      simulates execTransaction, then sends it from the deployer (who only pays gas).
 *
 *   DEPLOYMENT_NAME=84532-v5 BASE_DEPLOYER_KEY=… npx hardhat run scripts/seed-pool-v5.ts --network baseSepolia
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { network } from 'hardhat';
import {
  concat, encodeFunctionData, encodePacked, getAddress, hashTypedData, parseAbi, recoverTypedDataAddress, size, zeroAddress,
  type Address, type Hex,
} from 'viem';
import { parse, stringify } from './lib/config.ts';
import { loadSuiteConfigV5, loadSuiteConfigV6 } from './lib/configV5.ts';
import { launchPosition } from './lib/poolV5.ts';

const ERC20 = parseAbi(['function approve(address spender, uint256 amount) returns (bool)', 'function balanceOf(address) view returns (uint256)']);
const FACTORY = parseAbi(['function getPool(address, address, uint24) view returns (address)']);
const POOL = parseAbi(['function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)', 'function liquidity() view returns (uint128)']);
const NPM = parseAbi([
  'function createAndInitializePoolIfNecessary(address token0, address token1, uint24 fee, uint160 sqrtPriceX96) payable returns (address pool)',
  'struct MintParams { address token0; address token1; uint24 fee; int24 tickLower; int24 tickUpper; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; address recipient; uint256 deadline; }',
  'function mint(MintParams params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
]);
const MULTISEND = parseAbi(['function multiSend(bytes transactions) payable']);
const SAFE = parseAbi([
  'function nonce() view returns (uint256)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)',
]);
export const SAFE_TX_TYPES = {
  SafeTx: [
    { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' }, { name: 'operation', type: 'uint8' },
    { name: 'safeTxGas', type: 'uint256' }, { name: 'baseGas', type: 'uint256' }, { name: 'gasPrice', type: 'uint256' },
    { name: 'gasToken', type: 'address' }, { name: 'refundReceiver', type: 'address' }, { name: 'nonce', type: 'uint256' },
  ],
} as const;

const { viem } = await network.create();
const publicClient = await viem.getPublicClient();
const [deployer] = await viem.getWalletClients();
if (!deployer) { console.error('no deployer account'); process.exit(2); }
const chainId = await publicClient.getChainId();
if (chainId === 1 || chainId === 8453) { console.error('refusing: testnet only'); process.exit(2); }
// SUITE=v6 seeds the v6 float into tDRIVE/USDC (config/v6.json); the default is v5's tDRIVE/WETH
const suite = process.env.SUITE === 'v6' ? 'v6' : 'v5';
const cfg = suite === 'v6' ? loadSuiteConfigV6() : loadSuiteConfigV5();
const recordName = process.env.DEPLOYMENT_NAME ?? `${chainId}-${suite}`;
const record = parse<{ contracts: Record<string, { address: Address }>; guardian: Address }>(readFileSync(new URL(`../deployments/${recordName}.json`, import.meta.url), 'utf8'));
const token = record.contracts.token?.address;
const safe = record.guardian;
if (!token || !safe) { console.error(`the ${suite} record has no token or guardian`); process.exit(2); }
const txFile = new URL(`../deployments/${chainId}-${suite}-pool-tx.json`, import.meta.url);
const step = process.env.SEED_STEP;

const amount = cfg.amounts.liquidity;
const p = launchPosition({ token, weth: cfg.pool.weth, priceUsd: cfg.pool.priceUsd, ethUsd: cfg.pool.ethUsd, fee: cfg.pool.fee, tickSpacing: cfg.pool.tickSpacing, tickUpper: cfg.pool.tickUpper, amount, quoteDecimals: cfg.pool.quoteDecimals });

async function poolState(): Promise<{ pool: Address; sqrtPriceX96: bigint; liquidity: bigint }> {
  const pool = await publicClient.readContract({ address: cfg.pool.factory, abi: FACTORY, functionName: 'getPool', args: [p.token0, p.token1, p.fee] }) as Address;
  if (pool === zeroAddress) return { pool, sqrtPriceX96: 0n, liquidity: 0n };
  const [sqrtPriceX96] = await publicClient.readContract({ address: pool, abi: POOL, functionName: 'slot0' }) as readonly [bigint, number, number, number, number, number, boolean];
  const liquidity = await publicClient.readContract({ address: pool, abi: POOL, functionName: 'liquidity' }) as bigint;
  return { pool, sqrtPriceX96, liquidity };
}

if (step === 'propose') {
  const bal = await publicClient.readContract({ address: token, abi: ERC20, functionName: 'balanceOf', args: [safe] }) as bigint;
  if (bal < amount) { console.error(`the Safe holds ${bal}, not the ${amount} to seed`); process.exit(2); }
  const st = await poolState();
  if (st.sqrtPriceX96 !== 0n) { console.error(`the pool ${st.pool} is already initialised at sqrtPriceX96 ${st.sqrtPriceX96} (ours ${p.sqrtPriceX96}); stop and decide`); process.exit(2); }
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400);
  const calls: { to: Address; data: Hex }[] = [
    { to: token, data: encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [cfg.pool.positionManager, amount] }) },
    { to: cfg.pool.positionManager, data: encodeFunctionData({ abi: NPM, functionName: 'createAndInitializePoolIfNecessary', args: [p.token0, p.token1, p.fee, p.sqrtPriceX96] }) },
    { to: cfg.pool.positionManager, data: encodeFunctionData({ abi: NPM, functionName: 'mint', args: [{
      token0: p.token0, token1: p.token1, fee: p.fee, tickLower: p.tickLower, tickUpper: p.tickUpper,
      amount0Desired: p.amount0Desired, amount1Desired: p.amount1Desired, amount0Min: p.amount0Min, amount1Min: p.amount1Min, recipient: safe, deadline,
    }] }) },
  ];
  // MultiSend packs each call as operation(uint8) ‖ to ‖ value(uint256) ‖ data length(uint256) ‖ data
  const packed = concat(calls.map((c) => encodePacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'], [0, c.to, 0n, BigInt(size(c.data)), c.data])));
  const message = {
    to: cfg.safe.multiSendCallOnly, value: 0n, data: encodeFunctionData({ abi: MULTISEND, functionName: 'multiSend', args: [packed] }), operation: 1,
    safeTxGas: 0n, baseGas: 0n, gasPrice: 0n, gasToken: zeroAddress, refundReceiver: zeroAddress,
    nonce: await publicClient.readContract({ address: safe, abi: SAFE, functionName: 'nonce' }) as bigint,
  } as const;
  const domain = { chainId, verifyingContract: safe } as const;
  const safeTxHash = hashTypedData({ domain, types: SAFE_TX_TYPES, primaryType: 'SafeTx', message });
  const onchain = await publicClient.readContract({ address: safe, abi: SAFE, functionName: 'getTransactionHash', args: [message.to, message.value, message.data, message.operation, message.safeTxGas, message.baseGas, message.gasPrice, message.gasToken, message.refundReceiver, message.nonce] });
  if (onchain !== safeTxHash) throw new Error(`safeTxHash mismatch: ${onchain} vs ${safeTxHash}`);
  // Never overwrite a proposed tx with a different one: owners may already be signing the recorded
  // safeTxHash, and a re-run always makes a new hash (the mint deadline is now + 7 days), so
  // overwriting would orphan every signature collected for the recorded proposal.
  if (existsSync(txFile)) {
    const prev = parse<{ safeTxHash?: string }>(readFileSync(txFile, 'utf8'));
    if (prev.safeTxHash?.toLowerCase() !== safeTxHash.toLowerCase()) {
      console.error(`deployments/${chainId}-${suite}-pool-tx.json already proposes ${prev.safeTxHash}; refusing to overwrite it with ${safeTxHash} (move it aside first if that proposal was never signed)`);
      process.exit(2);
    }
  }
  writeFileSync(txFile, stringify({
    what: `Seed Uniswap v3 tDRIVE/${cfg.pool.quoteSymbol} ${p.fee / 10_000}% from the Safe: ${amount} wei tDRIVE, ticks ${p.tickLower}..${p.tickUpper}, start tick ${p.tick} ($${cfg.pool.priceUsd} at ${cfg.pool.quoteSymbol} $${cfg.pool.ethUsd})`,
    safe, chainId, safeTxHash, domain, primaryType: 'SafeTx', message, position: p, deadline,
  }) + '\n');
  console.log(`safeTxHash ${safeTxHash}\nwritten deployments/${chainId}-${suite}-pool-tx.json; collect ${cfg.safe.threshold} owner signatures of that hash`);
} else if (step === 'execute') {
  if (!existsSync(txFile)) { console.error('propose first'); process.exit(2); }
  const tx = parse<{ safeTxHash: Hex; domain: { chainId: number; verifyingContract: Address }; message: any }>(readFileSync(txFile, 'utf8'));
  const sigs = JSON.parse(readFileSync(process.env.SIGNATURES ?? 'sigs.json', 'utf8')) as { signer: Address; signature: Hex }[];
  // compare lower-case: the same address can come back from the chain in another checksum case
  const owners = (await publicClient.readContract({ address: safe, abi: SAFE, functionName: 'getOwners' }) as Address[]).map((o) => o.toLowerCase());
  const threshold = Number(await publicClient.readContract({ address: safe, abi: SAFE, functionName: 'getThreshold' }));
  const good: { signer: Address; signature: Hex }[] = [];
  for (const s of sigs) {
    const who = await recoverTypedDataAddress({ domain: tx.domain, types: SAFE_TX_TYPES, primaryType: 'SafeTx', message: tx.message, signature: s.signature });
    if (who.toLowerCase() !== s.signer.toLowerCase() || !owners.includes(who.toLowerCase())) { console.error(`signature for ${s.signer} recovers to ${who}: not an owner's`); process.exit(2); }
    if (!good.some((g) => g.signer === getAddress(who))) good.push({ signer: getAddress(who), signature: s.signature });
  }
  if (good.length < threshold) { console.error(`${good.length} valid signatures, ${threshold} needed`); process.exit(2); }
  const st = await poolState();
  if (st.sqrtPriceX96 !== 0n && st.sqrtPriceX96 !== p.sqrtPriceX96) console.log(`note: the pool already exists at sqrtPriceX96 ${st.sqrtPriceX96}; the mint's minimums decide`);
  // Safe wants signatures sorted by signer address, ascending
  const signatures = concat(good.sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : 1)).map((g) => g.signature));
  const m = tx.message;
  const args = [m.to, BigInt(m.value), m.data, Number(m.operation), BigInt(m.safeTxGas), BigInt(m.baseGas), BigInt(m.gasPrice), m.gasToken, m.refundReceiver, signatures] as const;
  // estimateGas simulates the whole call on the node; Hardhat's eth_call simulation ran it short of gas and the
  // inner MultiSend reverted (GS013), though the same call passes with the node's own estimate (5.46M gas)
  const gas = await publicClient.estimateGas({ account: deployer.account, to: safe, data: encodeFunctionData({ abi: SAFE, functionName: 'execTransaction', args }) });
  const hash = await deployer.writeContract({ address: safe, abi: SAFE, functionName: 'execTransaction', args, account: deployer.account, chain: deployer.chain, gas: (gas * 12n) / 10n });
  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (receipt.status !== 'success') throw new Error('execTransaction reverted');
  const after = await poolState();
  console.log(`seeded in ${hash}: pool ${after.pool}, sqrtPriceX96 ${after.sqrtPriceX96}, liquidity ${after.liquidity}`);
} else {
  console.error('set SEED_STEP=propose or SEED_STEP=execute');
  process.exit(2);
}
