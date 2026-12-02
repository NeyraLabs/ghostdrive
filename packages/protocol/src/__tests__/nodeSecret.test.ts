import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chooseStore } from '../nodeSecret.js';

const ENV_KEYS = ['GHOSTDRIVE_NODE_KEK', 'GHOSTDRIVE_NODE_KEK_FILE', 'GHOSTDRIVE_SECRET_STORE', 'CREDENTIALS_DIRECTORY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_CURRENT_DESKTOP'] as const;
const VALID_KEK = 'ab'.repeat(32);

describe('chooseStore KEK handling', () => {
  let saved: Record<string, string | undefined>;
  let dir: string;

  beforeEach(() => {
    saved = {};
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    dir = mkdtempSync(join(tmpdir(), 'ghostdrive-kek-test-'));
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses a GHOSTDRIVE_NODE_KEK that is set but not 64 hex characters', async () => {
    process.env.GHOSTDRIVE_NODE_KEK = Buffer.alloc(32, 7).toString('base64'); // a natural mistake: base64, not hex
    await expect(chooseStore()).rejects.toThrow(/GHOSTDRIVE_NODE_KEK is set but is not 64 hex characters/);
  });

  it('refuses a KEK file that does not hold 64 hex characters', async () => {
    const file = join(dir, 'kek');
    writeFileSync(file, 'not-a-key\n');
    process.env.GHOSTDRIVE_NODE_KEK_FILE = file;
    await expect(chooseStore()).rejects.toThrow(/does not hold 64 hex characters/);
  });

  it('uses the env store for a valid 64-hex KEK', async () => {
    process.env.GHOSTDRIVE_NODE_KEK = VALID_KEK;
    await expect(chooseStore()).resolves.toBe('env');
  });

  it('falls back to the file store when no KEK is set at all', async () => {
    await expect(chooseStore()).resolves.toBe('file');
  });
});
