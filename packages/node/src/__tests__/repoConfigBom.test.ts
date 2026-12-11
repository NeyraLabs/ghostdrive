import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initRepo, openRepo, setConfig } from '../repo.js';

let dir = '';
const savedStore = process.env.GHOSTDRIVE_SECRET_STORE;

afterEach(async () => {
  if (savedStore === undefined) delete process.env.GHOSTDRIVE_SECRET_STORE;
  else process.env.GHOSTDRIVE_SECRET_STORE = savedStore;
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = '';
});

describe('config.json with a UTF-8 BOM', () => {
  it('opens and updates a repository whose config a Windows editor saved with a BOM', async () => {
    process.env.GHOSTDRIVE_SECRET_STORE = 'file';
    dir = await mkdtemp(join(tmpdir(), 'gd-repo-bom-'));
    await initRepo(dir, { apiPort: 15995 });
    const configPath = join(dir, 'config.json');
    await writeFile(configPath, `\uFEFF${await readFile(configPath, 'utf8')}`);
    expect((await openRepo(dir)).config.apiPort).toBe(15995);
    expect((await setConfig(dir, { apiPort: 15996 })).apiPort).toBe(15996);
    expect((await openRepo(dir)).config.apiPort).toBe(15996);
  });
});
