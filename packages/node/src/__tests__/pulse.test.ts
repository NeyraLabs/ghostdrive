import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Libp2p } from '@libp2p/interface';
import { solvePulseWork, verifyPulseJoin, PULSE_WORK_BITS } from '@ghostdrive/protocol';
import { Pulse, ONLINE_WINDOW_MS } from '../pulse.js';

const NODE = '/ghostdrive/kad/1.0.0';
const BITS = 8; // tests solve quickly; the relay checks PULSE_WORK_BITS

type Listener = (e: { detail: { remotePeer: { toString(): string } } }) => void;
function fakeLibp2p(conns: { id: string; node: boolean }[]) {
  const listeners: Listener[] = [];
  const peer = (id: string) => ({ toString: () => id, id });
  const lp = {
    peerId: { toString: () => 'self' },
    getConnections: () => conns.map((c) => ({ remotePeer: peer(c.id) })),
    peerStore: { get: async (p: { id: string }) => ({ protocols: conns.find((c) => c.id === p.id)?.node ? [NODE] : ['/ipfs/id/1.0.0'] }) },
    addEventListener: (_: string, f: Listener) => { listeners.push(f); },
  };
  return { lp: lp as unknown as Libp2p, close: (id: string) => listeners.forEach((f) => f({ detail: { remotePeer: peer(id) } })) };
}

let dir = '';
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'gd-pulse-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function join1(method = 'passkey') {
  const ticket = randomBytes(32).toString('hex');
  const nonce = await solvePulseWork(ticket, BITS);
  return { ticket, method, nonce };
}

describe('pulse', () => {
  it('needs real work for a join, at the full difficulty by default', async () => {
    const j = await join1();
    expect(verifyPulseJoin(j, BITS)).toBe(true);
    expect(verifyPulseJoin({ ...j, method: 'email' }, BITS)).toBe(false);
    expect(verifyPulseJoin({ ...j, ticket: 'xyz' }, BITS)).toBe(false);
    expect(PULSE_WORK_BITS).toBeGreaterThanOrEqual(16);
  });

  it('counts online devices, nodes among them, and peers seen in the last two minutes', async () => {
    let t = 1_000_000;
    const f = fakeLibp2p([{ id: 'browser1', node: false }, { id: 'node1', node: true }]);
    const pulse = new Pulse({ libp2p: f.lp, dir, port: 0, nodeProtocol: NODE, now: () => t });
    await pulse.start();
    f.close('browser2');
    expect(await pulse.stats()).toMatchObject({ online: 3, nodes: 1 });
    t += ONLINE_WINDOW_MS + 1;
    expect((await pulse.stats()).online).toBe(2);
    await pulse.stop();
  });

  it('counts each ticket once, by method and day, keeps them across restarts, and limits an address', async () => {
    const t = Date.parse('2026-11-06T10:00:00Z');
    const f = fakeLibp2p([]);
    const opts = { libp2p: f.lp, dir, port: 0, nodeProtocol: NODE, now: () => t };
    const pulse = new Pulse(opts);
    await pulse.start();
    // The relay checks the full difficulty: test joins below it are refused.
    const weak = await join1();
    expect(pulse.join(weak, 'a')).toBe('invalid');
    const strong = { ticket: randomBytes(32).toString('hex'), method: 'wallet' };
    const nonce = await solvePulseWork(strong.ticket);
    expect(pulse.join({ ...strong, nonce }, 'a')).toBe('counted');
    expect(pulse.join({ ...strong, nonce }, 'b')).toBe('known');
    const s = await pulse.stats();
    expect(s.joined).toEqual({ total: 1, today: 1, byMethod: { passkey: 0, phrase: 0, wallet: 1, device: 0 } });
    await pulse.stop();
    // the ticket, its method and when: nothing about who sent it
    const saved = (await readFile(join(dir, 'joins.log'), 'utf8')).trim().split('\n');
    expect(saved).toEqual([`${strong.ticket} wallet ${t}`]);
    const again = new Pulse(opts);
    await again.start();
    expect((await again.stats()).joined.total).toBe(1);
    await again.stop();
  }, 60_000);

  it('says when people last joined and how many joined in each of the last 24 hours, across restarts', async () => {
    let t = Date.parse('2026-11-10T05:30:00Z');
    const f = fakeLibp2p([]);
    const logs: string[] = [];
    const opts = { libp2p: f.lp, dir, port: 0, nodeProtocol: NODE, now: () => t, workBits: BITS, log: (l: string) => logs.push(l) };
    const pulse = new Pulse(opts);
    await pulse.start();
    expect((await pulse.stats()).recent).toEqual({ lastJoinAt: null, byHour: Array(24).fill(0) });
    expect(pulse.join(await join1(), 'a')).toBe('counted');
    t += 3_600_000; // 06:30
    expect(pulse.join(await join1('phrase'), 'b')).toBe('counted');
    expect(pulse.join(await join1('phrase'), 'c')).toBe('counted');
    const r = (await pulse.stats()).recent!;
    expect(r.lastJoinAt).toBe(t);
    expect(r.byHour.slice(-2)).toEqual([1, 2]); // 05:00 and 06:00, the current hour last
    expect(r.byHour.reduce((a, b) => a + b, 0)).toBe(3);
    await pulse.stop();
    const again = new Pulse(opts);
    await again.start();
    expect((await again.stats()).recent!.byHour.slice(-2)).toEqual([1, 2]);
    // nobody for three hours: the relay says so in its log, once per gap
    t += 3 * 3_600_000 + 1;
    again.checkQuiet(); again.checkQuiet();
    expect(logs.filter((l) => /no new member/.test(l))).toHaveLength(1);
    await again.stop();
  }, 60_000);

  // every new ticket counted all tickets and rewrote the whole joins.json on the relay's event loop
  // (570 ms and 92 MB at a million tickets), per join
  it('adds a member by appending one line, never rewriting what is saved, and keeps them all across a restart', async () => {
    const t = Date.parse('2026-11-10T05:30:00Z');
    const old = { v: 1, tickets: { a: ['passkey', '2026-11-09'], b: ['phrase', '2026-11-10'] }, hours: { '2026-11-10T04': 1 }, last: t - 3_600_000 };
    await writeFile(join(dir, 'joins.json'), JSON.stringify(old));
    const before = await stat(join(dir, 'joins.json'));
    const f = fakeLibp2p([]);
    const opts = { libp2p: f.lp, dir, port: 0, nodeProtocol: NODE, workBits: BITS, now: () => t };
    const pulse = new Pulse(opts);
    await pulse.start();
    for (let i = 0; i < 3; i++) expect(pulse.join(await join1('passkey'), `198.51.100.${i}`)).toBe('counted');
    await pulse.stop();
    expect((await stat(join(dir, 'joins.json'))).mtimeMs).toBe(before.mtimeMs);
    expect((await readFile(join(dir, 'joins.log'), 'utf8')).trim().split('\n')).toHaveLength(3);
    const again = new Pulse(opts);
    await again.start();
    const s = await again.stats();
    expect(s.joined).toEqual({ total: 5, today: 4, byMethod: expect.objectContaining({ passkey: 4, phrase: 1 }) });
    expect(s.recent?.lastJoinAt).toBe(t);
    expect(s.recent?.byHour.slice(-2)).toEqual([1, 3]);
    await again.stop();
  });

  it('limits how many new tickets one address can add per hour', async () => {
    const f = fakeLibp2p([]);
    const pulse = new Pulse({ libp2p: f.lp, dir, port: 0, nodeProtocol: NODE, workBits: BITS, perAddressPerHour: 2 });
    await pulse.start();
    expect(pulse.join(await join1(), 'x')).toBe('counted');
    expect(pulse.join(await join1(), 'x')).toBe('counted');
    expect(pulse.join(await join1(), 'x')).toBe('limited');
    expect(pulse.join(await join1(), 'y')).toBe('counted');
    await pulse.stop();
  });

  it('counts one IPv6 /64 as one network over HTTP, whichever of its addresses sends', async () => {
    const f = fakeLibp2p([]);
    const pulse = new Pulse({ libp2p: f.lp, dir, port: 15372, nodeProtocol: NODE, workBits: BITS, perAddressPerHour: 1 });
    await pulse.start();
    const post = async (ip: string) => (await fetch('http://127.0.0.1:15372/pulse/join', { method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify(await join1()) })).status;
    expect(await post('2001:db8:1:2::1')).toBe(204);
    expect(await post('2001:db8:1:2::2')).toBe(429);
    expect(await post('2001:db8:1:3::1')).toBe(204);
    await pulse.stop();
  });

  it('refuses a join posted from another site (its visitors would spend their own addresses on it)', async () => {
    const f = fakeLibp2p([]);
    const pulse = new Pulse({ libp2p: f.lp, dir, port: 15373, nodeProtocol: NODE, workBits: BITS });
    await pulse.start();
    const post = async (origin: string) => (await fetch('http://127.0.0.1:15373/pulse/join', { method: 'POST', headers: { 'Content-Type': 'text/plain', Origin: origin }, body: JSON.stringify(await join1()) })).status;
    expect(await post('https://evil.example')).toBe(403);
    expect(await post('https://www.ghostdrive.com')).toBe(204);
    expect((await pulse.stats()).joined.total).toBe(1);
    await pulse.stop();
  });

  it('serves stats and joins over HTTP on loopback', async () => {
    const f = fakeLibp2p([{ id: 'p', node: false }]);
    const pulse = new Pulse({ libp2p: f.lp, dir, port: 15371, nodeProtocol: NODE, workBits: BITS });
    await pulse.start();
    const j = await join1('phrase');
    const post = await fetch('http://127.0.0.1:15371/pulse/join', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://www.ghostdrive.com' }, body: JSON.stringify(j) });
    expect(post.status).toBe(204);
    expect(post.headers.get('access-control-allow-origin')).toBe('https://www.ghostdrive.com');
    expect((await fetch('http://127.0.0.1:15371/pulse/join', { method: 'POST', body: '{"ticket":"no"}' })).status).toBe(400);
    const stats = await (await fetch('http://127.0.0.1:15371/pulse/stats')).json() as { online: number; joined: { total: number; byMethod: Record<string, number> } };
    expect(stats.online).toBe(1);
    expect(stats.joined.byMethod.phrase).toBe(1);
    expect((await fetch('http://127.0.0.1:15371/other')).status).toBe(404);
    await pulse.stop();
  });
});

describe('pulse: damaged saved joins', () => {
  it('one damaged joins.log line does not hide the members after it', async () => {
    const t = Date.parse('2026-11-06T10:00:00Z');
    const ticket = 'a'.repeat(64);
    await writeFile(join(dir, 'joins.log'), `bad wallet 99999999999999999999\n${ticket} wallet ${t - 1000}\n`);
    const f = fakeLibp2p([]);
    const pulse = new Pulse({ libp2p: f.lp, dir, port: 0, nodeProtocol: NODE, now: () => t });
    await pulse.start();
    expect((await pulse.stats()).joined).toMatchObject({ total: 1, today: 1 });
    await pulse.stop();
  });

  it('one damaged joins.json entry does not hide the members after it', async () => {
    const t = Date.parse('2026-11-06T10:00:00Z');
    const ticket = 'b'.repeat(64);
    await writeFile(join(dir, 'joins.json'), JSON.stringify({ v: 1, tickets: { bad: 42, [ticket]: ['wallet', '2026-11-06'] }, hours: {}, last: t }));
    const f = fakeLibp2p([]);
    const pulse = new Pulse({ libp2p: f.lp, dir, port: 0, nodeProtocol: NODE, now: () => t });
    await pulse.start();
    expect((await pulse.stats()).joined).toMatchObject({ total: 1, today: 1 });
    await pulse.stop();
  });
});
