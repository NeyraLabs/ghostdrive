import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { request } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryBlockstore, bytesEqual, readFile } from '@ghostdrive/protocol';
import { GhostNode } from '../host.js';
import { createApiServer } from '../api.js';
import { UploadSessions } from '../uploads.js';

const TOKEN = 'upload-token';
let node: GhostNode;
let api: Server;
let base = '';
let dir = '';

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gd-uploads-'));
  node = await GhostNode.create({
    listen: ['/ip4/127.0.0.1/tcp/0'], identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)), blocks: new MemoryBlockstore(),
  });
  api = createApiServer(node, TOKEN, { uploadsDir: join(dir, 'uploads'), corsOrigins: ['https://app.example.com'] });
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
});
afterAll(async () => { api.close(); await node.stop(); await rm(dir, { recursive: true, force: true }); });

const call = (method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, ...headers }, ...(body !== undefined ? { body } : {}) });

describe('resumable uploads', () => {
  it('assembles a file from pieces, survives a dropped request, and equals POST /v1/add', async () => {
    const data = new Uint8Array(randomBytes(3_000_000));
    const { id } = (await (await call('POST', '/v1/uploads', JSON.stringify({ size: data.length, name: 'big.bin', policy: 'convergent' }), { 'Content-Type': 'application/json' })).json()) as { id: string };

    // 1 MB arrives, then a request dies halfway: the client sends 500 kB of a 1 MB body and hangs up.
    expect((await (await call('PATCH', `/v1/uploads/${id}`, Buffer.from(data.subarray(0, 1_000_000)), { 'Upload-Offset': '0' })).json())).toEqual({ offset: 1_000_000 });
    await new Promise<void>((resolve) => {
      const req = request(`${base}/v1/uploads/${id}`, { method: 'PATCH', headers: { Authorization: `Bearer ${TOKEN}`, 'Upload-Offset': '1000000', 'Content-Length': '1000000' } });
      req.on('error', () => resolve());
      req.write(Buffer.from(data.subarray(1_000_000, 1_500_000)), () => { setTimeout(() => { req.destroy(); resolve(); }, 100); });
    });
    await new Promise((r) => setTimeout(r, 200));
    const status = (await (await call('GET', `/v1/uploads/${id}`)).json()) as { offset: number; size: number };
    expect(status.size).toBe(data.length);
    expect(status.offset).toBeGreaterThanOrEqual(1_000_000);
    expect(status.offset).toBeLessThanOrEqual(1_500_000);

    // A stale offset is refused with the real one, which the client continues from.
    const stale = await call('PATCH', `/v1/uploads/${id}`, Buffer.from(data.subarray(0, 10)), { 'Upload-Offset': '0' });
    expect(stale.status).toBe(409);
    expect(stale.headers.get('upload-offset')).toBe(String(status.offset));
    // Completing early is refused.
    expect((await call('POST', `/v1/uploads/${id}/complete`)).status).toBe(409);
    // Bytes past the declared size are refused before anything is written.
    expect((await call('PATCH', `/v1/uploads/${id}`, Buffer.from(data.subarray(status.offset)).length ? Buffer.concat([Buffer.from(data.subarray(status.offset)), Buffer.alloc(1)]) : Buffer.alloc(1), { 'Upload-Offset': String(status.offset) })).status).toBe(413);
    expect(((await (await call('GET', `/v1/uploads/${id}`)).json()) as { offset: number }).offset).toBe(status.offset);

    await call('PATCH', `/v1/uploads/${id}`, Buffer.from(data.subarray(status.offset)), { 'Upload-Offset': String(status.offset) });
    const done = (await (await call('POST', `/v1/uploads/${id}/complete`)).json()) as { cap: string; size: number };
    expect(done.size).toBe(data.length);
    expect(bytesEqual((await readFile(node.drive.store, done.cap)).bytes, data)).toBe(true);
    // Same bytes through the one-shot route: the same capability (convergent).
    const one = (await (await call('POST', '/v1/add?name=big.bin&policy=convergent', Buffer.from(data))).json()) as { cap: string };
    expect(one.cap).toBe(done.cap);
    // A client that lost the response gets the same capability again; the plaintext is gone from disk.
    expect(((await (await call('POST', `/v1/uploads/${id}/complete`)).json()) as { cap: string }).cap).toBe(done.cap);
    expect(((await (await call('GET', `/v1/uploads/${id}`)).json()) as { done: boolean; cap: string })).toMatchObject({ done: true, cap: done.cap });
    expect((await readdir(join(dir, 'uploads'))).some((f) => f.endsWith('.part'))).toBe(false);
    expect((await call('PATCH', `/v1/uploads/${id}`, Buffer.alloc(1), { 'Upload-Offset': String(data.length) })).status).toBe(409);
    expect((await call('DELETE', `/v1/uploads/${id}`)).status).toBe(200);
    expect((await readdir(join(dir, 'uploads'))).length).toBe(0);
  }, 60_000);

  it('validates input, needs the token, and deletes sessions', async () => {
    expect((await fetch(`${base}/v1/uploads`, { method: 'POST', body: '{"size":1}' })).status).toBe(401);
    expect((await call('POST', '/v1/uploads', JSON.stringify({ size: -1 }))).status).toBe(400);
    expect((await call('GET', '/v1/uploads/../../etc')).status).toBe(404);
    expect((await call('GET', '/v1/uploads/zz')).status).toBe(404);
    const { id } = (await (await call('POST', '/v1/uploads', JSON.stringify({ size: 10 }))).json()) as { id: string };
    expect((await call('DELETE', `/v1/uploads/${id}`)).status).toBe(200);
    expect((await call('GET', `/v1/uploads/${id}`)).status).toBe(404);
    // An empty file completes at once.
    const empty = (await (await call('POST', '/v1/uploads', JSON.stringify({ size: 0, name: 'empty' }))).json()) as { id: string };
    const r = (await (await call('POST', `/v1/uploads/${empty.id}/complete`)).json()) as { cap: string; size: number };
    expect(r.size).toBe(0);
    // Browsers: PATCH and Upload-Offset are allowed for a web client's origin.
    const pre = await fetch(`${base}/v1/uploads`, { method: 'OPTIONS', headers: { Origin: 'https://app.example.com', 'Access-Control-Request-Method': 'PATCH' } });
    expect(pre.headers.get('access-control-allow-methods')).toMatch(/PATCH/);
    expect(pre.headers.get('access-control-allow-headers')).toMatch(/Upload-Offset/);
  });

  it('sessions survive a restart and idle ones are swept', async () => {
    const sessions = new UploadSessions(join(dir, 'restart'));
    const s = await sessions.create({ size: 5 });
    const { Readable } = await import('node:stream');
    await sessions.append(s.id, 0, Readable.from([Buffer.from('abc')]));
    const again = new UploadSessions(join(dir, 'restart')); // a new daemon process
    expect((await again.status(s.id)).offset).toBe(3);
    const old = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    for (const f of await readdir(join(dir, 'restart'))) await utimes(join(dir, 'restart', f), old, old);
    expect(await again.sweep()).toBe(1);
    await expect(again.status(s.id)).rejects.toThrow(/no such upload/);
  });
});

describe('upload disk quota', () => {
  it('open sessions together cannot promise more than the quota or the free disk', async () => {
    const sessions = new UploadSessions(join(dir, 'quota'));
    const results: (number | 'ok')[] = [];
    for (let i = 0; i < 3; i++) {
      try { await sessions.create({ size: 200 * 1024 ** 3, name: `big-${i}` }); results.push('ok'); }
      catch (err) { results.push((err as { status?: number }).status ?? -1); }
    }
    // 600 GiB promised is over the 512 GiB quota, so at least the third is refused, and only ever with 507
    expect(results.at(-1)).toBe(507);
    expect(results.every((r) => r === 'ok' || r === 507)).toBe(true);
  });

  it('completed sessions still holding their result do not consume the open-upload quota', async () => {
    const quotaDir = join(dir, 'quota-completed');
    await mkdir(quotaDir, { recursive: true });
    // Two completed 256 GiB uploads: complete() removes the .part file and keeps
    // .json + .done for a day so a client that lost the response can retry.
    for (const id of ['a'.repeat(32), 'b'.repeat(32)]) {
      await writeFile(join(quotaDir, `${id}.json`), JSON.stringify({
        id, size: 256 * 1024 ** 3, name: 'big', mime: 'application/octet-stream', policy: 'random', created: Date.now(),
      }));
      await writeFile(join(quotaDir, `${id}.done`), JSON.stringify({ cap: 'x', cid: 'y', stats: {} }));
    }
    const sessions = new UploadSessions(quotaDir);
    await expect(sessions.create({ size: 1, name: 'small' })).resolves.toMatchObject({ size: 1 });
  });
});
