/**
 * Verifies every contract in deployments/<chainId>.json on the block explorers, with the exact constructor
 * arguments the deploy recorded. Blockscout needs no key; Basescan (Etherscan v2) needs ETHERSCAN_API_KEY in the
 * keystore or the environment.
 *
 *   npx hardhat run scripts/verify-testnet.ts --network baseSepolia
 *   VERIFY_PROVIDERS=blockscout npx hardhat run scripts/verify-testnet.ts --network baseSepolia
 *   VERIFY_ONLY=kernelBoard VERIFY_PROVIDERS=sourcify npx hardhat run scripts/verify-testnet.ts --network baseSepolia
 */
import { readFileSync } from 'node:fs';
import hre from 'hardhat';
import { verifyContract } from '@nomicfoundation/hardhat-verify/verify';
import { parse } from './lib/config.ts';
import type { DeploymentRecord } from './lib/suite.ts';

const { viem } = await hre.network.create();
const chainId = await (await viem.getPublicClient()).getChainId();
const record = parse<DeploymentRecord>(readFileSync(new URL(`../deployments/${chainId}.json`, import.meta.url), 'utf8'));
const providers = (process.env.VERIFY_PROVIDERS ?? 'blockscout,etherscan').split(',').map((s) => s.trim()) as ('blockscout' | 'etherscan' | 'sourcify')[];

const only = process.env.VERIFY_ONLY?.split(',').map((s) => s.trim()); // e.g. VERIFY_ONLY=kernelBoard
if (only) {
  // A mistyped name must not silently verify nothing (or only the correctly spelled subset) and exit 0.
  const unknown = only.filter((key) => !Object.hasOwn(record.contracts, key));
  if (unknown.length > 0) {
    console.error(`VERIFY_ONLY names no contract in deployments/${chainId}.json: ${unknown.map((key) => JSON.stringify(key)).join(', ')} (have: ${Object.keys(record.contracts).join(', ')})`);
    process.exit(2);
  }
}

let failures = 0;
for (const [key, c] of Object.entries(record.contracts)) {
  if (only && !only.includes(key)) continue;
  const artifact = await hre.artifacts.readArtifact(c.name);
  const fqn = `${artifact.sourceName}:${artifact.contractName}`;
  for (const provider of providers) {
    // Explorers rate-limit (HTTP 429); back off and retry rather than fail the run.
    for (let attempt = 1; ; attempt++) {
      try {
        await verifyContract({ address: c.address, constructorArgs: c.args, contract: fqn, provider }, hre);
        console.log(`ok   ${provider.padEnd(10)} ${key.padEnd(16)} ${c.address}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message.split('\n')[0] : String(err);
        if (/already verified/i.test(msg ?? '')) { console.log(`ok   ${provider.padEnd(10)} ${key.padEnd(16)} already verified`); break; }
        if (/429|too many requests/i.test(msg ?? '') && attempt < 6) { await new Promise((r) => setTimeout(r, 15_000 * attempt)); continue; }
        failures += 1;
        console.log(`FAIL ${provider.padEnd(10)} ${key.padEnd(16)} ${msg}`);
      }
      break;
    }
    await new Promise((r) => setTimeout(r, 3_000));
  }
}
if (failures > 0) { console.error(`${failures} verification(s) failed`); process.exit(1); }
