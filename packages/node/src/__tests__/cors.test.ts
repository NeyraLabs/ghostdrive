import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { originAllowed, relayCors } from '../cors.js';

describe('which pages may call a relay service', () => {
  it('by default ghostdrive.com, the desktop shell and this computer; a list replaces that', () => {
    for (const o of ['https://www.ghostdrive.com', 'https://ghostdrive.com', 'app://ghostdrive', 'http://localhost:5173', 'http://127.0.0.1:5385', 'http://[::1]:5173', 'https://localhost:5173', 'https://[::1]:5173', undefined]) expect(originAllowed(o), String(o)).toBe(true);
    for (const o of ['https://evil.example', 'https://ghostdrive.com.evil.example', 'https://evilghostdrive.com', 'http://www.ghostdrive.com', 'http://[::2]:5173', 'https://127.0.0.1.evil.example', 'null']) expect(originAllowed(o), o).toBe(false);
    expect(originAllowed('https://partner.example', ['https://partner.example'])).toBe(true);
    expect(originAllowed('https://www.ghostdrive.com', ['https://partner.example'])).toBe(false);
  });

  describe('over HTTP', () => {
    let server: Server; let base = ''; let ran = 0;
    beforeAll(async () => {
      server = createServer((req, res) => { if (!relayCors(req, res, undefined)) { res.writeHead(403).end(); return; } ran++; res.writeHead(204).end(); });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((r) => server.close(() => r())));
    it('refuses a write from another site before doing anything, and lets reads and non-browsers through', async () => {
      const post = (origin?: string) => fetch(base, { method: 'POST', headers: { 'Content-Type': 'text/plain', ...(origin ? { Origin: origin } : {}) }, body: 'x' });
      expect((await post('https://evil.example')).status).toBe(403);
      expect(ran).toBe(0);
      const ok = await post('https://www.ghostdrive.com');
      expect(ok.status).toBe(204);
      expect(ok.headers.get('access-control-allow-origin')).toBe('https://www.ghostdrive.com');
      expect((await post()).status).toBe(204);
      const read = await fetch(base, { headers: { Origin: 'https://evil.example' } });
      expect(read.status).toBe(204);
      expect(read.headers.get('access-control-allow-origin')).toBeNull();
    });
  });
});
