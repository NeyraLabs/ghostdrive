import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initRepo, openRepo, replaceVaultRoot, setConfig } from '../repo.js';
import { PLAIN_FILE, SEALED_FILE, plainWarning, readSecret } from '../secretStore.js';

const KEK = randomBytes(32).toString('hex');
let dir = '';
const saved = { store: process.env.GHOSTDRIVE_SECRET_STORE, kek: process.env.GHOSTDRIVE_NODE_KEK, kekFile: process.env.GHOSTDRIVE_NODE_KEK_FILE, creds: process.env.CREDENTIALS_DIRECTORY };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gd-secret-'));
  process.env.GHOSTDRIVE_SECRET_STORE = 'env';
  process.env.GHOSTDRIVE_NODE_KEK = KEK;
});
afterEach(async () => {
  process.env.GHOSTDRIVE_SECRET_STORE = saved.store;
  if (saved.kek === undefined) delete process.env.GHOSTDRIVE_NODE_KEK; else process.env.GHOSTDRIVE_NODE_KEK = saved.kek;
  if (saved.kekFile === undefined) delete process.env.GHOSTDRIVE_NODE_KEK_FILE; else process.env.GHOSTDRIVE_NODE_KEK_FILE = saved.kekFile;
  if (saved.creds === undefined) delete process.env.CREDENTIALS_DIRECTORY; else process.env.CREDENTIALS_DIRECTORY = saved.creds;
  await rm(dir, { recursive: true, force: true });
});

describe('node secret on disk', () => {
  it('is sealed: no plaintext file, the root bytes appear nowhere in the repository', async () => {
    const root = new Uint8Array(randomBytes(32));
    const repo = await initRepo(dir, { apiPort: 15990 }, root.slice());
    expect(repo.secretStore).toBe('env');
    expect(Buffer.from(repo.vaultRoot).equals(Buffer.from(root))).toBe(true);
    expect(existsSync(join(dir, PLAIN_FILE))).toBe(false);
    const sealed = await readFile(join(dir, SEALED_FILE));
    expect(sealed.includes(Buffer.from(root))).toBe(false);
    expect(sealed.includes(Buffer.from(Buffer.from(root).toString('base64')))).toBe(false);
    expect((await stat(join(dir, SEALED_FILE))).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'config.json'))).mode & 0o777).toBe(0o600);
  });

  it('does not open with another key, and says which store it needs', async () => {
    await initRepo(dir, { apiPort: 15991 });
    process.env.GHOSTDRIVE_NODE_KEK = randomBytes(32).toString('hex');
    await expect(openRepo(dir)).rejects.toThrow(/does not open/);
    delete process.env.GHOSTDRIVE_NODE_KEK;
    await expect(openRepo(dir)).rejects.toThrow(/GHOSTDRIVE_NODE_KEK/);
  });

  it('seals an old plaintext secret.key on the next start and removes the plaintext', async () => {
    process.env.GHOSTDRIVE_SECRET_STORE = 'file';
    const root = new Uint8Array(randomBytes(32));
    await initRepo(dir, { apiPort: 15992 }, root.slice());
    const plain = await readFile(join(dir, PLAIN_FILE));
    expect(plain.length).toBe(64);
    process.env.GHOSTDRIVE_SECRET_STORE = 'env';
    const repo = await openRepo(dir);
    expect(repo.secretStore).toBe('env');
    expect(Buffer.from(repo.vaultRoot).equals(Buffer.from(root))).toBe(true);
    expect(Buffer.from(repo.identitySeed).equals(plain.subarray(0, 32))).toBe(true);
    expect(existsSync(join(dir, PLAIN_FILE))).toBe(false);
    expect(existsSync(join(dir, SEALED_FILE))).toBe(true);
  });

  it('keeps working from the plaintext when sealing is impossible, and seals later', async () => {
    process.env.GHOSTDRIVE_SECRET_STORE = 'file';
    await initRepo(dir, { apiPort: 15993 });
    process.env.GHOSTDRIVE_SECRET_STORE = 'env';
    delete process.env.GHOSTDRIVE_NODE_KEK;
    const repo = await openRepo(dir);
    expect(repo.secretStore).toBe('file');
    expect(existsSync(join(dir, PLAIN_FILE))).toBe(true);
    expect(existsSync(join(dir, SEALED_FILE))).toBe(false);
  });

  it('removes a plaintext copy a crash left beside the sealed one', async () => {
    await initRepo(dir, { apiPort: 15994 });
    await writeFile(join(dir, PLAIN_FILE), randomBytes(64), { mode: 0o600 });
    const { secret } = await readSecret(dir);
    expect(secret.length).toBe(64);
    expect(existsSync(join(dir, PLAIN_FILE))).toBe(false);
  });

  it('moves to new words inside the seal', async () => {
    const before = await initRepo(dir, { apiPort: 15995 }, new Uint8Array(randomBytes(32)));
    const next = new Uint8Array(randomBytes(32));
    await replaceVaultRoot(dir, next.slice());
    const after = await openRepo(dir);
    expect(Buffer.from(after.vaultRoot).equals(Buffer.from(next))).toBe(true);
    expect(Buffer.from(after.identitySeed).equals(Buffer.from(before.identitySeed))).toBe(true);
    expect(existsSync(join(dir, PLAIN_FILE))).toBe(false);
  });
});

describe('storage-only node', () => {
  it('never takes your words and never turns backup on', async () => {
    await expect(initRepo(dir, { storageOnly: true }, new Uint8Array(32))).rejects.toThrow(/storage-only/);
    await initRepo(dir, { apiPort: 15996, storageOnly: true });
    await expect(replaceVaultRoot(dir, new Uint8Array(randomBytes(32)))).rejects.toThrow(/storage-only/);
    await expect(setConfig(dir, { backup: true })).rejects.toThrow(/storage-only/);
  });

  it('says what an unsealed key exposes: the vault on a vault node, only the identity on a storage-only node', () => {
    process.env.GHOSTDRIVE_SECRET_STORE = 'file';
    const vault = plainWarning(dir);
    expect(vault).toMatch(/vault key unsealed/);
    const storage = plainWarning(dir, { storageOnly: true });
    expect(storage).toMatch(/storage node's identity key unsealed/);
    expect(storage).toMatch(/No vault is kept here/);
    expect(storage).not.toMatch(/vault key/);
    expect(storage).not.toMatch(/init --storage-only/);
  });

  it('a storage-only node opens with its config read before the secret', async () => {
    process.env.GHOSTDRIVE_SECRET_STORE = 'file';
    await initRepo(dir, { apiPort: 15996, storageOnly: true });
    const repo = await openRepo(dir);
    expect(repo.config.storageOnly).toBe(true);
    expect(repo.secretStore).toBe('file');
  });

  it('takes the KEK from a file (GHOSTDRIVE_NODE_KEK_FILE), so it is in no environment', async () => {
    const kekFile = join(dir, '..', `${dir.split('/').pop()}-kek`);
    await writeFile(kekFile, `${KEK}\n`, { mode: 0o400 });
    delete process.env.GHOSTDRIVE_NODE_KEK;
    process.env.GHOSTDRIVE_NODE_KEK_FILE = kekFile;
    try {
      const root = new Uint8Array(randomBytes(32));
      const repo = await initRepo(dir, { apiPort: 15996 }, root.slice());
      expect(repo.secretStore).toBe('env');
      // the same file opens it again; the environment never held the key
      const again = await openRepo(dir);
      expect(Buffer.from(again.vaultRoot).equals(Buffer.from(root))).toBe(true);
      // and a GHOSTDRIVE_NODE_KEK with the same hex opens what the file sealed
      delete process.env.GHOSTDRIVE_NODE_KEK_FILE;
      process.env.GHOSTDRIVE_NODE_KEK = KEK;
      expect(Buffer.from((await openRepo(dir)).vaultRoot).equals(Buffer.from(root))).toBe(true);
    } finally { await rm(kekFile, { force: true }); }
  });

  it('reads the systemd credential ghostdrive-node-kek from $CREDENTIALS_DIRECTORY and seals an old plaintext key with it', async () => {
    process.env.GHOSTDRIVE_SECRET_STORE = 'file';
    const root = new Uint8Array(randomBytes(32));
    await initRepo(dir, { apiPort: 15997 }, root.slice());
    const plain = await readFile(join(dir, PLAIN_FILE));
    const creds = await mkdtemp(join(tmpdir(), 'gd-creds-'));
    try {
      await writeFile(join(creds, 'ghostdrive-node-kek'), KEK, { mode: 0o400 });
      delete process.env.GHOSTDRIVE_SECRET_STORE;
      delete process.env.GHOSTDRIVE_NODE_KEK;
      process.env.CREDENTIALS_DIRECTORY = creds;
      const repo = await openRepo(dir);
      expect(repo.secretStore).toBe('env');
      expect(Buffer.from(repo.identitySeed).equals(plain.subarray(0, 32))).toBe(true);
      expect(existsSync(join(dir, PLAIN_FILE))).toBe(false);
      expect(existsSync(join(dir, SEALED_FILE))).toBe(true);
      // without the credential it does not open, and says where the key is expected
      delete process.env.CREDENTIALS_DIRECTORY;
      await expect(openRepo(dir)).rejects.toThrow(/ghostdrive-node-kek/);
    } finally { await rm(creds, { recursive: true, force: true }); }
  });

  it('names the KEK file when it does not hold the key', async () => {
    await initRepo(dir, { apiPort: 15998 });
    const bad = join(dir, '..', `${dir.split('/').pop()}-bad`);
    await writeFile(bad, 'not a key', { mode: 0o400 });
    delete process.env.GHOSTDRIVE_NODE_KEK;
    process.env.GHOSTDRIVE_NODE_KEK_FILE = bad;
    try { await expect(openRepo(dir)).rejects.toThrow(new RegExp(`the file ${bad.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} does not hold`)); }
    finally { await rm(bad, { force: true }); }
  });

  it('tightens a loose api.token on open and refuses an empty one', async () => {
    await initRepo(dir, { apiPort: 15999 });
    await chmod(join(dir, 'api.token'), 0o644);
    const repo = await openRepo(dir);
    expect(repo.apiToken.length).toBeGreaterThan(0);
    expect((await stat(join(dir, 'api.token'))).mode & 0o777).toBe(0o600);
    await writeFile(join(dir, 'api.token'), '  \n');
    await expect(openRepo(dir)).rejects.toThrow(/api\.token.*empty/);
  });
});
