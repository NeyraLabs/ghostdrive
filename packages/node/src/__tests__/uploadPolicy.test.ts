import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UploadSessions } from '../uploads.js';

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });

describe('upload key policy', () => {
  it('refuses a policy it does not know instead of silently storing with a random key', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-upload-policy-'));
    dirs.push(dir);
    const sessions = new UploadSessions(dir);
    await expect(sessions.create({ size: 1, policy: 'convergentt' })).rejects.toMatchObject({ status: 400 });
    await expect(sessions.create({ size: 1, policy: 123 })).rejects.toMatchObject({ status: 400 });
    expect((await sessions.create({ size: 1, policy: 'convergent' })).policy).toBe('convergent');
    expect((await sessions.create({ size: 1, policy: 'random' })).policy).toBe('random');
    expect((await sessions.create({ size: 1 })).policy).toBe('random');
  });
});

describe('POST /v1/add key policy', () => {
  it('answers 400 for a policy it does not know, and stores a known one', async () => {
    const { randomBytes } = await import('node:crypto');
    const { MemoryBlockstore } = await import('@ghostdrive/protocol');
    const { GhostNode } = await import('../host.js');
    const { createApiServer } = await import('../api.js');
    const node = await GhostNode.create({
      listen: ['/ip4/127.0.0.1/tcp/0'],
      identitySeed: new Uint8Array(randomBytes(32)),
      vaultRoot: new Uint8Array(randomBytes(32)),
      blocks: new MemoryBlockstore(),
    });
    const api = createApiServer(node, 'policy-token');
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
    try {
      const base = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
      const headers = { Authorization: 'Bearer policy-token' };
      const bad = await fetch(`${base}/v1/add?name=x.txt&policy=convergentt`, { method: 'POST', headers, body: 'hello' });
      expect(bad.status).toBe(400);
      const good = await fetch(`${base}/v1/add?name=x.txt&policy=convergent`, { method: 'POST', headers, body: 'hello' });
      expect(good.status).toBe(200);
    } finally {
      api.close();
      await node.stop();
    }
  }, 60_000);
});
