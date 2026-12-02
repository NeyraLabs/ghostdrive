import { afterAll, beforeAll, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { KeyRing } from '@ghostdrive/protocol';
import { Ghostdrive } from '../client.js';

let server: Server;
let url = '';
let status = 503;
let keys: KeyRing;
const seen: string[] = [];
beforeAll(async () => {
  keys = await KeyRing.fromRootMaterial(crypto.getRandomValues(new Uint8Array(32)));
  server = createServer((req, res) => {
    seen.push(req.url ?? '');
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: status === 404 ? 'nobody is receiving' : 'lookup service unavailable' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

it.each([401, 503])('preserves lookup HTTP %i rather than reporting an absent recipient', async (code) => {
  status = code;
  seen.length = 0;
  const gd = new Ghostdrive({ url, token: 'lookup-regression-token', keys, prove: false });
  await expect(gd.messages.send('b'.repeat(52), 'hello')).rejects.toMatchObject({
    name: 'GhostdriveError', status: code, message: 'lookup service unavailable',
  });
  expect(seen).toEqual(['/v1/lookup']);
});

it('keeps the mailbox-key guidance for an actual missing recipient', async () => {
  status = 404;
  const gd = new Ghostdrive({ url, token: 'lookup-regression-token', keys, prove: false });
  await expect(gd.messages.send('b'.repeat(52), 'hello')).rejects.toThrow(/pass their mailbox key as boxKey/);
});

it('preserves an unreachable-node error instead of blaming the recipient', async () => {
  const gd = new Ghostdrive({ url: 'http://127.0.0.1:1', token: 'lookup-regression-token', keys, prove: false });
  await expect(gd.messages.send('b'.repeat(52), 'hello')).rejects.toThrow(/cannot reach the Ghostdrive node/);
});
