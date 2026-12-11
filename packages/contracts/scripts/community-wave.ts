/**
 * Builds a CommunityWaves wave from an eligibility list and prints exactly what the publisher sends; writes every
 * account's proof to deployments/claims/. Sends nothing: on the testnet the publisher is the owner's wallet, which
 * calls publishWave from the block explorer's "Write contract" tab or `cast send`.
 *
 *   WAVE=1 WAVE_INPUT=wave1.json npx tsx scripts/community-wave.ts
 *
 * wave1.json: { "0xAccount": "3.69", "0xOther": "6.39" }   (DRIVE, up to 18 decimals)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseEther } from 'viem';
import { buildWaveTree } from './lib/waves.ts';

const wave = BigInt(process.env.WAVE ?? '0');
if (wave < 1n) { console.error('set WAVE (1-based)'); process.exit(2); }
const path = process.env.WAVE_INPUT;
if (!path) { console.error('set WAVE_INPUT'); process.exit(2); }
const rows = JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>;
const tree = buildWaveTree(wave, new Map(Object.entries(rows).map(([a, v]) => [a, parseEther(v)])));
const out = {
  wave: wave.toString(), root: tree.root, total: tree.total.toString(), perUserCap: tree.maxAmount.toString(),
  claims: Object.fromEntries(Object.keys(rows).map((a) => [a, { amount: tree.amount(a).toString(), proof: tree.proof(a) }])),
};
mkdirSync(new URL('../deployments/claims/', import.meta.url), { recursive: true });
const file = new URL(`../deployments/claims/wave${wave}.json`, import.meta.url);
const serialized = JSON.stringify(out, null, 2) + '\n';
// Never overwrite a wave's proofs with a different tree: once its root is published, the recorded
// proofs are the only way claimants can claim, and a re-run with an edited list would destroy them.
// Re-running with the same list is fine and leaves the file as it is.
if (existsSync(file) && readFileSync(file, 'utf8') !== serialized) {
  console.error(`deployments/claims/wave${wave}.json already exists with different contents; refusing to overwrite its proofs (move it aside first if this wave was never published)`);
  process.exit(2);
}
writeFileSync(file, serialized);
console.log(`publishWave(${wave}, ${tree.root}, ${tree.total}, ${tree.maxAmount})`);
console.log(`proofs: ${file.pathname}`);
