import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cidOf } from '@ghostdrive/protocol';
import { ProviderHealth, choosePair, filecoinCold, operatorOf, pairFits } from '../filecoinCold.js';
import { StorageBroker } from '../storageBroker.js';

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });

const p = (id: number, url: string, max = 1n << 30n) => ({ id: BigInt(id), name: `p${id}`, serviceURL: url, maxPieceSize: max });

describe('choosing Filecoin providers', () => {
  it('puts the two copies with two different operators, even when the SDK prefers two machines of one', () => {
    expect(operatorOf('https://calib2.ezpdpz.net')).toBe('ezpdpz.net');
    const all = [p(9, 'https://calib.ezpdpz.net'), p(2, 'https://calib2.ezpdpz.net'), p(4, 'https://caliberation-pdp.infrafolio.com')];
    expect(choosePair(all, [9n, 2n], 16 << 20)).toEqual([9n, 4n]);
  });

  it('skips providers that do not take a piece that large, and says so when too few operators are left', () => {
    const all = [p(1, 'https://a.one.io', 1n << 20n), p(2, 'https://b.two.io'), p(3, 'https://c.three.io')];
    expect(choosePair(all, [1n], 16 << 20)).toEqual([2n, 3n]);
    expect(() => choosePair([p(2, 'https://b.two.io'), p(5, 'https://x.two.io')], [], 1 << 20)).toThrow(/distinct operators/);
  });
});

describe('revalidating the remembered pair', () => {
  const size = 16 << 20;
  const active = [p(1, 'https://a.one.io'), p(2, 'https://b.two.io'), p(3, 'https://c.three.io')];

  it('keeps a pair whose providers are still active and take a piece that large', () => {
    expect(pairFits(active, [1n, 2n], size)).toBe(true);
  });

  it('drops a pair a provider has left the active list', () => {
    expect(pairFits(active.slice(1), [1n, 2n], size)).toBe(false);
  });

  it('drops a pair too small for the next segment', () => {
    const small = [p(1, 'https://a.one.io', 1n << 20n), p(2, 'https://b.two.io')];
    expect(pairFits(small, [1n, 2n], size)).toBe(false);
    expect(pairFits(small, [1n, 2n], 1 << 20)).toBe(true);
  });

  it('drops a pair collapsed onto one operator, excluded, or short a copy', () => {
    const oneOperator = [p(1, 'https://a.one.io'), p(2, 'https://x.one.io')];
    expect(pairFits(oneOperator, [1n, 2n], size)).toBe(false);
    expect(pairFits(active, [1n, 2n], size, 2, new Set([2n]))).toBe(false);
    expect(pairFits(active, [1n], size)).toBe(false);
    expect(pairFits(active, [1n, 1n], size)).toBe(false);
  });

  it('keeps the pair when the active list cannot be read', () => {
    expect(pairFits(null, [1n, 2n], size)).toBe(true);
  });
});

describe('a provider that keeps failing', () => {
  // a provider answered 'Network request failed' and the pair, chosen once, was never chosen again
  it('is left out for a day after three failures in a row, and the pair is chosen without it', () => {
    const h = new ProviderHealth();
    const t = 1_000_000;
    expect(h.failed(1n, t)).toBe(false);
    h.ok(1n); // a success in between starts the count again
    expect(h.failed(1n, t)).toBe(false);
    expect(h.failed(1n, t)).toBe(false);
    expect(h.failed(1n, t)).toBe(true);
    expect([...h.excluded(t + 1000)]).toEqual([1n]);
    expect([...h.excluded(t + 24 * 3_600_000 + 1)]).toEqual([]);
    const all = [p(1, 'https://a.one.io'), p(2, 'https://b.two.io'), p(3, 'https://c.three.io')];
    expect(choosePair(all, [1n, 2n], 1 << 20, 2, h.excluded(t + 1000))).toEqual([2n, 3n]);
  });
  it('is remembered across a restart through the state', () => {
    const h = new ProviderHealth();
    for (let i = 0; i < 3; i++) h.failed(7n, 5_000);
    const again = ProviderHealth.from(JSON.parse(JSON.stringify(h.toJSON())));
    expect([...again.excluded(6_000)]).toEqual([7n]);
  });
});

// Live, on Calibration, only with a funded broker wallet: GHOSTDRIVE_FILECOIN_TEST_KEY=<wallet.json> npx vitest run filecoinCold
const keyFile = process.env.GHOSTDRIVE_FILECOIN_TEST_KEY;
describe.skipIf(!keyFile)('the broker on Filecoin Calibration (live)', () => {
  it('sends a segment to two operators and reads a block back from Filecoin by its byte range', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'broker-live-'));
    dirs.push(dir);
    const key = (JSON.parse(await readFile(keyFile!, 'utf8')) as { key: `0x${string}` }).key;
    const lines: string[] = [];
    const cold = await filecoinCold({ key, network: 'calibration', stateFile: join(dir, 'filecoin.json'), log: (l) => lines.push(l) });
    const broker = new StorageBroker({ dir, port: 0, cold, freeBytes: 10_000_000, segmentBytes: 1 << 20, flushAfterMs: 0 });
    await broker.start();
    const bytes = new Uint8Array(200_000).map((_, i) => (i * 7 + 3) & 0xff);
    const cid = await cidOf(bytes);
    const { Identity, signStoragePut } = await import('@ghostdrive/protocol');
    const me = await Identity.fromSeed(new Uint8Array(32).fill(42));
    const req = await signStoragePut(me, [{ cid, size: bytes.length }]);
    const put = await fetch(`http://127.0.0.1:${broker.port}/storage/put`, { method: 'POST', headers: { 'X-Ghost-Request': Buffer.from(JSON.stringify(req)).toString('base64url') }, body: bytes });
    expect(put.status).toBe(200);
    const t0 = Date.now();
    await broker.flushCold(true);
    console.log(`segment on Filecoin in ${Date.now() - t0} ms`, lines);
    expect(broker.usage(me.ghostId)).toMatchObject({ coldBytes: 200_000, coldCopies: 2 });
    await broker.evictHot(cid);
    const t1 = Date.now();
    expect(await broker.block(cid)).toEqual(bytes);
    console.log(`block read back from Filecoin in ${Date.now() - t1} ms`);
    await broker.stop();
  }, 600_000);
});
