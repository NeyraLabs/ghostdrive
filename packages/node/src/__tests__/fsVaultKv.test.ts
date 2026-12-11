import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FsVaultKV } from '../repo.js';

describe('FsVaultKV.get', () => {
  it('returns undefined only when the entry is genuinely missing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-fsvaultkv-'));
    try {
      const kv = new FsVaultKV(dir);
      await expect(kv.get('k1')).resolves.toBeUndefined();
      await kv.put('k1', { keyId: 'k', sealed: 'abc' });
      await expect(kv.get('k1')).resolves.toEqual({ keyId: 'k', sealed: 'abc' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rethrows non-ENOENT read errors instead of reporting the entry missing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-fsvaultkv-'));
    try {
      const kv = new FsVaultKV(dir);
      await mkdir(join(dir, `${Buffer.from('k1').toString('base64url')}.json`)); // reading a directory fails with EISDIR
      await expect(kv.get('k1')).rejects.toMatchObject({ code: 'EISDIR' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
