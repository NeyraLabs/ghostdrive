/**
 * Builds a CommunityWaves wave from an eligibility list and prints exactly what the publisher sends; writes every
 * account's proof to deployments/claims/. Sends nothing: on the testnet the publisher is the owner's wallet, which
 * calls publishWave from the block explorer's "Write contract" tab or `cast send`.
 *
 *   WAVE=1 WAVE_INPUT=wave1.json npx tsx scripts/community-wave.ts
 *
 * wave1.json: { "0xAccount": "3.69", "0xOther": "6.39" }   (DRIVE, up to 18 decimals)
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseEther } from 'viem';
import { buildWaveTree } from './lib/waves.ts';

const wave = BigInt(process.env.WAVE ?? '0');
if (wave < 1n) { console.error('set WAVE (1-based)'); process.exit(2); }
const path = process.env.WAVE_INPUT;
if (!path) { console.error('set WAVE_INPUT'); process.exit(2); }
const rows = JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>;
const entries = Object.entries(rows).map(([a, v]) => [a, parseEther(v)] as const);
const tree = buildWaveTree(wave, new Map(entries));
const out = {
  wave: wave.toString(), root: tree.root, total: tree.total.toString(), perUserCap: tree.maxAmount.toString(),
  // buildWaveTree drops zero (and negative) amounts, so only positive entries have a proof to write
  claims: Object.fromEntries(entries.filter(([, v]) => v > 0n).map(([a]) => [a, { amount: tree.amount(a).toString(), proof: tree.proof(a) }])),
};
mkdirSync(new URL('../deployments/claims/', import.meta.url), { recursive: true });
const file = new URL(`../deployments/claims/wave${wave}.json`, import.meta.url);
writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
console.log(`publishWave(${wave}, ${tree.root}, ${tree.total}, ${tree.maxAmount})`);
console.log(`proofs: ${file.pathname}`);
