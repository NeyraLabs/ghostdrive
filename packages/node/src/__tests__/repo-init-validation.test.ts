import { afterEach, expect, it } from 'vitest';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initRepo, isInitialized, openRepo } from '../repo.js';

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

it('leaves a rejected configuration uninitialized so corrected options can be retried', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ghostdrive-init-validation-'));
  temporary.push(root);
  const path = join(root, 'node');

  await expect(initRepo(path, { apiPort: 65536 })).rejects.toThrow();
  expect(isInitialized(path)).toBe(false);
  await expect(readdir(path)).rejects.toMatchObject({ code: 'ENOENT' });

  const repo = await initRepo(path, { apiPort: 0 });
  expect(repo.config.apiPort).toBe(0);
  expect((await openRepo(path)).apiToken).toBe(repo.apiToken);
});
