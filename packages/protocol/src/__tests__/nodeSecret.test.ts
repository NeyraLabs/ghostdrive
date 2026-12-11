import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { chooseStore, readSecret, writeSecret } from '../nodeSecret.js';

const KEYS = ['GHOSTDRIVE_SECRET_STORE', 'GHOSTDRIVE_NODE_KEK', 'GHOSTDRIVE_NODE_KEK_FILE', 'CREDENTIALS_DIRECTORY'] as const;
const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of KEYS) {
    const v = saved.get(k);
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});
const clear = (): void => { for (const k of KEYS) delete process.env[k]; };

describe('node secret store choice', () => {
  it('refuses a mistyped GHOSTDRIVE_NODE_KEK instead of falling through to the plaintext file store', async () => {
    clear();
    process.env.GHOSTDRIVE_NODE_KEK = 'not-64-hex';
    await expect(chooseStore()).rejects.toThrow(/GHOSTDRIVE_NODE_KEK does not hold 64 hex/);
    const dir = await mkdtemp(join(tmpdir(), 'ghost-node-secret-'));
    await expect(writeSecret(dir, new Uint8Array(64).fill(3))).rejects.toThrow(/GHOSTDRIVE_NODE_KEK/);
    // nothing was written unsealed behind the operator's back
    await expect(readFile(join(dir, 'secret.key'))).rejects.toThrow();
    await expect(readFile(join(dir, 'secret.sealed'))).rejects.toThrow();
  });

  it('refuses a KEK file that does not hold 64 hex characters', async () => {
    clear();
    const dir = await mkdtemp(join(tmpdir(), 'ghost-node-secret-'));
    const kekFile = join(dir, 'kek');
    await writeFile(kekFile, 'abcd\n');
    process.env.GHOSTDRIVE_NODE_KEK_FILE = kekFile;
    await expect(chooseStore()).rejects.toThrow(/does not hold 64 hex/);
    process.env.GHOSTDRIVE_NODE_KEK_FILE = join(dir, 'missing');
    await expect(chooseStore()).rejects.toThrow(/cannot be read/);
  });

  it('still seals and reads back under a well-formed operator KEK', async () => {
    clear();
    process.env.GHOSTDRIVE_NODE_KEK = 'ab'.repeat(32);
    const dir = await mkdtemp(join(tmpdir(), 'ghost-node-secret-'));
    const secret = new Uint8Array(64).fill(9);
    expect(await writeSecret(dir, secret)).toBe('env');
    const back = await readSecret(dir);
    expect(back.store).toBe('env');
    expect([...back.secret]).toEqual([...secret]);
  });
});
