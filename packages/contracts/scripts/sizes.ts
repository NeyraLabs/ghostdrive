/** Prints the deployed bytecode size of every compiled contract (EIP-170 limit: 24,576 bytes). `npx tsx scripts/sizes.ts` */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../artifacts/contracts', import.meta.url)); // pathname keeps %20 etc. in checkout paths with spaces
const rows: [string, number][] = [];
const walk = (dir: string): void => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { walk(p); continue; }
    if (!name.endsWith('.json') || name.endsWith('.dbg.json') || name === 'artifacts.d.ts') continue;
    const a = JSON.parse(readFileSync(p, 'utf8')) as { contractName?: string; deployedBytecode?: string };
    if (a.contractName && a.deployedBytecode && a.deployedBytecode.length > 2) rows.push([a.contractName, (a.deployedBytecode.length - 2) / 2]);
  }
};
walk(root);
for (const [n, s] of rows.sort((x, y) => y[1] - x[1])) console.log(`${n.padEnd(24)} ${String(s).padStart(6)} B${s > 24_576 ? '  OVER EIP-170' : ''}`);
