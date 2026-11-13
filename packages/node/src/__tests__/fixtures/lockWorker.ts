// A process that takes the owner lock at a set moment and logs when it holds it (ownerLock.test.ts).
import { appendFile } from 'node:fs/promises';
import { withOwnerLock } from '../../owner.js';

const [dir, log, startAt] = process.argv.slice(2);
while (Date.now() < Number(startAt)) await new Promise((r) => setTimeout(r, 1));
await withOwnerLock(dir!, async () => {
  await appendFile(log!, `enter ${process.pid} ${Date.now()}\n`);
  await new Promise((r) => setTimeout(r, 300));
  await appendFile(log!, `exit ${process.pid} ${Date.now()}\n`);
});
