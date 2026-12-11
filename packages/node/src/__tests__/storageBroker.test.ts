import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Identity, blindTokens, cidOf, finishTokens, quoteStorage, signStorageBuy, signStorageDrop, signStorageIssue, signStoragePut, signStorageRedeem, signStorageUsage,
  storageAccountSeed, type Signer, type TokenKey,
} from '@ghostdrive/protocol';
import { StorageBroker, type ColdStore, type StoragePayments } from '../storageBroker.js';

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });

/** Filecoin in memory: pieces by id, read back by Range as an SP's /piece endpoint does. */
function memoryCold(): ColdStore & { pieces: Map<string, Uint8Array> } {
  const pieces = new Map<string, Uint8Array>();
  return {
    pieces,
    async put(segment) {
      const pieceCid = `piece${pieces.size}`;
      pieces.set(pieceCid, segment.slice());
      return { pieceCid, copies: [1, 2].map((p) => ({ providerId: String(p), dataSetId: `ds${p}`, pieceId: '0', url: `mem://${p}/${pieceCid}` })) };
    },
    async read(url, start, end) {
      const piece = pieces.get(url.split('/').pop()!);
      if (!piece) throw new Error('no such piece');
      return piece.slice(start, end + 1);
    },
  };
}

async function blocks(seed: number, n: number, size: number): Promise<{ cid: string; bytes: Uint8Array }[]> {
  return Promise.all(Array.from({ length: n }, async (_, i) => {
    const bytes = new Uint8Array(size).map((_, j) => (seed * 131 + i * 17 + j) & 0xff);
    return { cid: await cidOf(bytes), bytes };
  }));
}

async function start(dir: string, cold: ColdStore, freeBytes = 10_000) {
  const b = new StorageBroker({ dir, port: 0, cold, freeBytes, segmentBytes: 1024 * 1024, flushAfterMs: 60_000 });
  await b.start();
  const base = `http://127.0.0.1:${b.port}`;
  const put = async (id: Signer, bs: { cid: string; bytes: Uint8Array }[], body?: Uint8Array, tier?: 'hot' | 'cold') => {
    const req = await signStoragePut(id, bs.map((x) => ({ cid: x.cid, size: x.bytes.length })), Date.now(), tier);
    return fetch(`${base}/storage/put`, {
      method: 'POST', headers: { 'X-Ghost-Request': Buffer.from(JSON.stringify(req)).toString('base64url') },
      body: (body ?? Buffer.concat(bs.map((x) => x.bytes))) as BodyInit,
    });
  };
  const usage = async (id: Signer) => (await fetch(`${base}/storage/usage`, { method: 'POST', body: JSON.stringify(await signStorageUsage(id)) })).json() as Promise<Record<string, number>>;
  const drop = async (id: Signer, cids: string[]) => fetch(`${base}/storage/drop`, { method: 'POST', body: JSON.stringify(await signStorageDrop(id, cids)) });
  const get = (cid: string) => fetch(`${base}/storage/block/${cid}`);
  return { b, put, usage, drop, get };
}

describe('storage broker: Filecoin failing', () => {
  // one failed flush stayed the result of every later one (the same error over and over, blocks never sent) because the
  // flush chain kept the rejection; then retries came every minute
  it('waits longer after each failed flush instead of trying every minute, and starts over after a success', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'broker-'));
    dirs.push(dir);
    let t = 1_000_000;
    const good = memoryCold();
    let failing = true;
    let tries = 0;
    const cold: ColdStore = { put: async (seg) => { tries++; if (failing) throw new Error('only 1 of 2 copies committed'); return good.put(seg); }, read: good.read };
    const b = new StorageBroker({ dir, port: 0, cold, freeBytes: 10_000, segmentBytes: 1 << 20, flushAfterMs: 60_000, now: () => t });
    await b.start();
    const me = await Identity.fromSeed(new Uint8Array(32).fill(9));
    const mine = await blocks(5, 1, 1000);
    const req = await signStoragePut(me, mine.map((x) => ({ cid: x.cid, size: x.bytes.length })), t);
    const r = await fetch(`http://127.0.0.1:${b.port}/storage/put`, { method: 'POST', headers: { 'X-Ghost-Request': Buffer.from(JSON.stringify(req)).toString('base64url') }, body: mine[0]!.bytes as BodyInit });
    expect(r.status).toBe(200);
    const tick = async (s: number) => { t += s * 1000; await b.flushCold(false).catch(() => undefined); };
    await tick(61); // the block waited long enough: first try, fails
    await tick(30); // within the 1 min pause
    await tick(30); // 1 min after: second try, fails (2 min pause)
    await tick(60); // still within it
    await tick(60); // second try + 2 min: third try
    expect(tries).toBe(3);
    failing = false;
    await tick(240); // after the 4 min pause: succeeds
    expect(tries).toBe(4);
    expect(good.pieces.size).toBe(1);
    await b.stop();
  });
});

describe('storage broker', () => {
  it('keeps a Ghost ID’s blocks hot, refuses past the quota, packs them into Filecoin and reads them back from there', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'broker-'));
    dirs.push(dir);
    const cold = memoryCold();
    const me = await Identity.fromSeed(new Uint8Array(32).fill(7));
    const s = await start(dir, cold);
    const mine = await blocks(1, 3, 2000);

    const ok = await s.put(me, mine);
    expect(ok.status).toBe(200);
    expect(await s.usage(me)).toMatchObject({ usedBytes: 6000, quotaBytes: 10_000, blocks: 3, coldBytes: 0 });
    expect(new Uint8Array(await (await s.get(mine[1]!.cid)).arrayBuffer())).toEqual(mine[1]!.bytes);

    const more = await blocks(2, 3, 2000);
    const full = await s.put(me, more);
    expect(full.status).toBe(402);
    expect(await full.json()).toMatchObject({ reason: 'quota', usedBytes: 6000, quotaBytes: 10_000 });

    // bytes that do not hash to the signed CIDs are refused and nothing is kept
    const other = await blocks(3, 1, 2000);
    const forged = await s.put(me, other, more[0]!.bytes);
    expect(forged.status).toBe(400);
    expect((await s.get(other[0]!.cid)).status).toBe(404);

    await s.b.flushCold(true);
    expect(cold.pieces.size).toBe(1);
    expect(await s.usage(me)).toMatchObject({ coldBytes: 6000, coldCopies: 2 });

    // the hot copy is gone (evicted, disk lost): the block comes back from Filecoin by its byte range, verified
    await s.b.evictHot(mine[0]!.cid);
    const back = await s.get(mine[0]!.cid);
    expect(back.status).toBe(200);
    expect(new Uint8Array(await back.arrayBuffer())).toEqual(mine[0]!.bytes);

    expect((await s.drop(me, [mine[2]!.cid])).status).toBe(200);
    expect(await s.usage(me)).toMatchObject({ usedBytes: 4000, blocks: 2 });
    await s.b.stop();

    // a restart rebuilds the ledger and the Filecoin index from disk
    const again = await start(dir, cold);
    expect(await again.usage(me)).toMatchObject({ usedBytes: 4000, blocks: 2, coldBytes: 4000 });
    expect((await again.get(mine[0]!.cid)).status).toBe(200);
    await again.b.stop();
  });

  it('keeps cold blocks only on Filecoin once packed, hot blocks also in the hot cache, and reports both', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'broker-'));
    dirs.push(dir);
    const cold = memoryCold();
    const reads: string[] = [];
    const counted: ColdStore = { put: (s) => cold.put(s), read: (u, a, b) => { reads.push(u); return cold.read(u, a, b); } };
    const me = await Identity.fromSeed(new Uint8Array(32).fill(8));
    const s = await start(dir, counted);
    const [h] = await blocks(4, 1, 1500);
    const [c] = await blocks(5, 1, 2500);
    expect((await s.put(me, [h!], undefined, 'hot')).status).toBe(200);
    expect((await s.put(me, [c!], undefined, 'cold')).status).toBe(200);
    // before packing, a cold block waits in the hot cache: nothing is lost
    expect(await s.usage(me)).toMatchObject({ usedBytes: 4000, hotBytes: 1500, coldOnlyBytes: 2500, coldBytes: 0, pendingBytes: 4000 });
    await s.b.flushCold(true);
    expect(await s.usage(me)).toMatchObject({ hotBytes: 1500, coldOnlyBytes: 2500, coldBytes: 4000, pendingBytes: 0 });
    expect((await s.get(h!.cid)).status).toBe(200);
    expect(reads).toHaveLength(0);
    const back = await s.get(c!.cid);
    expect(new Uint8Array(await back.arrayBuffer())).toEqual(c!.bytes);
    expect(reads).toHaveLength(1);
    // a cold block read once is not cached hot again
    await s.get(c!.cid);
    expect(reads).toHaveLength(2);
    await s.b.stop();
  });

  it('releases the hot copy of a packed block once nobody keeps it hot, and keeps it while someone does', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'broker-'));
    dirs.push(dir);
    const cold = memoryCold();
    const reads: string[] = [];
    const counted: ColdStore = { put: (s) => cold.put(s), read: (u, a, b) => { reads.push(u); return cold.read(u, a, b); } };
    const me = await Identity.fromSeed(new Uint8Array(32).fill(11));
    const other = await Identity.fromSeed(new Uint8Array(32).fill(12));
    const s = await start(dir, counted);
    const [x] = await blocks(8, 1, 1000);
    expect((await s.put(me, [x!], undefined, 'hot')).status).toBe(200);
    await s.b.flushCold(true);
    expect((await s.get(x!.cid)).status).toBe(200);
    expect(reads).toHaveLength(0); // served hot
    // the sole holder moves it to cold after packing: the hot copy is released
    expect((await s.put(me, [x!], undefined, 'cold')).status).toBe(200);
    expect((await s.get(x!.cid)).status).toBe(200);
    expect(reads).toHaveLength(1); // read back from Filecoin, not the hot cache
    // another holder keeping it hot restores (and keeps) the hot copy
    expect((await s.put(other, [x!], undefined, 'hot')).status).toBe(200);
    expect((await s.get(x!.cid)).status).toBe(200);
    expect(reads).toHaveLength(1);
    // that holder drops it while the first still keeps it cold: hot copy released again
    expect((await s.drop(other, [x!.cid])).status).toBe(200);
    expect((await s.get(x!.cid)).status).toBe(200);
    expect(reads).toHaveLength(2);
    await s.b.stop();
  });

  it('refuses a drop sent twice, so a replayed request cannot delete blocks kept again since', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'broker-'));
    dirs.push(dir);
    const s = await start(dir, memoryCold());
    const me = await Identity.fromSeed(new Uint8Array(32).fill(9));
    const [x] = await blocks(6, 1, 1000);
    await s.put(me, [x!]);
    const drop = JSON.stringify(await signStorageDrop(me, [x!.cid]));
    const base = `http://127.0.0.1:${s.b.port}`;
    expect((await fetch(`${base}/storage/drop`, { method: 'POST', body: drop })).status).toBe(200);
    await s.put(me, [x!]);
    expect((await fetch(`${base}/storage/drop`, { method: 'POST', body: drop })).status).toBe(409);
    expect(await s.usage(me)).toMatchObject({ usedBytes: 1000, blocks: 1 });
    await s.b.stop();
  });

  it('limits puts from one network a minute, before reading their blocks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'broker-'));
    dirs.push(dir);
    const b = new StorageBroker({ dir, port: 0, cold: memoryCold(), freeBytes: 10_000, segmentBytes: 1 << 20, flushAfterMs: 60_000, putsPerAddressPerMinute: 2 });
    await b.start();
    const me = await Identity.fromSeed(new Uint8Array(32).fill(10));
    const codes: number[] = [];
    for (const x of await blocks(7, 3, 100)) {
      const req = await signStoragePut(me, [{ cid: x.cid, size: 100 }]);
      const r = await fetch(`http://127.0.0.1:${b.port}/storage/put`, { method: 'POST', headers: { 'X-Ghost-Request': Buffer.from(JSON.stringify(req)).toString('base64url') }, body: x.bytes as BodyInit });
      codes.push(r.status);
    }
    expect(codes).toEqual([200, 200, 429]);
    await b.stop();
  });

  it('refuses an unsigned or stale request without reading blocks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'broker-'));
    dirs.push(dir);
    const s = await start(dir, memoryCold());
    const base = `http://127.0.0.1:${s.b.port}`;
    const r = await fetch(`${base}/storage/put`, { method: 'POST', body: new Uint8Array(10) });
    expect(r.status).toBe(401);
    const u = await fetch(`${base}/storage/usage`, { method: 'POST', body: JSON.stringify({ kind: 'storage_usage' }) });
    expect(u.status).toBe(401);
    await s.b.stop();
  });
});

describe('buying space', () => {
  const POOL = '0x00000000000000000000000000000000000000aa';
  /** The facilitator in memory: settles a payment once, by its permit nonce, and says why it refuses. */
  function fakePayments(): StoragePayments & { settled: unknown[] } {
    const used = new Set<string>();
    const settled: unknown[] = [];
    return {
      settled,
      payTo: POOL,
      facilitator: '0x00000000000000000000000000000000000000fa',
      asset: { network: 'base-sepolia', chainId: 84532, address: '0x00000000000000000000000000000000000000d1', name: 'Test DRIVE', version: '1' },
      async settle(header, req) {
        const p = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { payload: { permit: { nonce: string; value: string }; payTo: string; resource: string } };
        if (p.payload.payTo !== req.payTo || p.payload.resource !== req.resource || p.payload.permit.value !== req.maxAmountRequired) return { success: false, error: 'does not match' };
        if (used.has(p.payload.permit.nonce)) return { success: false, error: 'nonce used' };
        used.add(p.payload.permit.nonce);
        settled.push(p);
        return { success: true, txHash: `0x${String(settled.length).padStart(64, '0')}` };
      },
    };
  }
  const payment = (req: { payTo: string; resource: string; maxAmountRequired: string }, nonce: string) =>
    Buffer.from(JSON.stringify({ x402Version: 1, scheme: 'exact', network: 'base-sepolia', payload: { signature: '0x', permit: { owner: '0x01', spender: '0xfa', value: req.maxAmountRequired, nonce, deadline: '9999999999' }, payTo: req.payTo, resource: req.resource } })).toString('base64');

  it('quotes with 402 in x402 terms, grants the space once the payment settles, and never twice for one payment', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'broker-'));
    dirs.push(dir);
    const payments = fakePayments();
    const b = new StorageBroker({ dir, port: 0, cold: memoryCold(), freeBytes: 10_000, segmentBytes: 1 << 20, flushAfterMs: 60_000, payments });
    await b.start();
    const url = `http://127.0.0.1:${b.port}/storage/buy`;
    const me = await Identity.fromSeed(new Uint8Array(32).fill(21));
    const request = await signStorageBuy(me, { tier: 'hot', bytes: 1e9, months: 1 });

    const ask = await fetch(url, { method: 'POST', body: JSON.stringify({ request }) });
    expect(ask.status).toBe(402);
    const quote = (await ask.json()) as { x402Version: number; accepts: { maxAmountRequired: string; payTo: string; resource: string; asset: string }[] };
    expect(quote.x402Version).toBe(1);
    expect(quote.accepts[0]).toMatchObject({ maxAmountRequired: quoteStorage('hot', 1e9, 1).grossUnits.toString(), payTo: POOL, asset: payments.asset.address });

    const paid = await fetch(url, { method: 'POST', headers: { 'X-PAYMENT': payment(quote.accepts[0]!, '7') }, body: JSON.stringify({ request }) });
    expect(paid.status).toBe(200);
    expect(await paid.json()).toMatchObject({ txHash: expect.stringMatching(/^0x/) as unknown, usage: { quotaBytes: 10_000 + 1e9, purchasedBytes: 1e9 } });

    // the same signed request again, even with a fresh payment: the space was already granted for it
    const again = await fetch(url, { method: 'POST', headers: { 'X-PAYMENT': payment(quote.accepts[0]!, '8') }, body: JSON.stringify({ request }) });
    expect(again.status).toBe(409);
    expect(payments.settled).toHaveLength(1);

    // a payment for less than asked never reaches the facilitator
    const other = await signStorageBuy(me, { tier: 'cold', bytes: 1e9, months: 1 });
    const q2 = ((await (await fetch(url, { method: 'POST', body: JSON.stringify({ request: other }) })).json()) as typeof quote).accepts[0]!;
    const cheap = await fetch(url, { method: 'POST', headers: { 'X-PAYMENT': payment({ ...q2, maxAmountRequired: '1' }, '9') }, body: JSON.stringify({ request: other }) });
    expect(cheap.status).toBe(402);
    expect(payments.settled).toHaveLength(1);
    await b.stop();

    // a restart keeps what was bought
    const b2 = new StorageBroker({ dir, port: 0, cold: memoryCold(), freeBytes: 10_000, segmentBytes: 1 << 20, flushAfterMs: 60_000, payments });
    await b2.start();
    expect(b2.usage(me.ghostId)).toMatchObject({ purchasedBytes: 1e9 });
    await b2.stop();
  });

  it('says buying is not open where no payments are set up', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'broker-'));
    dirs.push(dir);
    const b = new StorageBroker({ dir, port: 0, cold: memoryCold(), freeBytes: 10_000, segmentBytes: 1 << 20, flushAfterMs: 60_000 });
    await b.start();
    const me = await Identity.fromSeed(new Uint8Array(32).fill(22));
    const r = await fetch(`http://127.0.0.1:${b.port}/storage/buy`, { method: 'POST', body: JSON.stringify({ request: await signStorageBuy(me, { tier: 'hot', bytes: 1e9, months: 1 }) }) });
    expect(r.status).toBe(503);
    await b.stop();
  });
});

describe('storage broker: unlinkable credits', () => {
  const T = 1_000_000;
  async function setup(legacyFreeUntil?: number) {
    const dir = await mkdtemp(join(tmpdir(), 'broker-tok-'));
    dirs.push(dir);
    const b = new StorageBroker({ dir, port: 0, cold: memoryCold(), freeBytes: 3 * T, segmentBytes: 1 << 20, flushAfterMs: 60_000, ...(legacyFreeUntil !== undefined ? { legacyFreeUntil } : {}) });
    await b.start();
    const base = `http://127.0.0.1:${b.port}`;
    const post = (path: string, body: unknown) => fetch(`${base}/storage/${path}`, { method: 'POST', body: JSON.stringify(body) });
    const key = (await (await fetch(`${base}/storage/token-key`)).json()) as TokenKey & { id: string };
    const issue = async (ghost: Signer, n: number) => {
      const { blinded, state } = blindTokens(key, n);
      const r = await post('issue', await signStorageIssue(ghost, key, blinded));
      return { r, tokens: r.status === 200 ? finishTokens(key, state, ((await r.json()) as { sigs: string[] }).sigs) : [] };
    };
    const put = async (id: Signer, bs: { cid: string; bytes: Uint8Array }[]) => fetch(`${base}/storage/put`, {
      method: 'POST', headers: { 'X-Ghost-Request': Buffer.from(JSON.stringify(await signStoragePut(id, bs.map((x) => ({ cid: x.cid, size: x.bytes.length }))))).toString('base64url') },
      body: Buffer.concat(bs.map((x) => x.bytes)) as BodyInit,
    });
    return { b, dir, key, issue, put, post };
  }

  it('issues tokens to a Ghost ID up to its free bytes; an account redeems them and keeps blocks without the Ghost ID', async () => {
    const s = await setup();
    const ghost = await Identity.fromSeed(new Uint8Array(32).fill(1));
    const account = await Identity.fromSeed(await storageAccountSeed(ghost));
    const { r, tokens } = await s.issue(ghost, 2);
    expect(r.status).toBe(200);
    expect((await s.issue(ghost, 2)).r.status).toBe(402); // only 1 MB left of its 3
    const red = await s.post('redeem', await signStorageRedeem(account, tokens));
    expect(red.status).toBe(200);
    expect(((await red.json()) as { credited: number }).credited).toBe(2 * T);
    const mine = await blocks(42, 2, 1000);
    expect((await s.put(account, mine)).status).toBe(200);
    // the broker's ledger names the account for the blocks, the Ghost ID only for how many tokens it had
    const log = await readFile(join(s.dir, 'ledger.jsonl'), 'utf8');
    const puts = log.split('\n').filter((l) => l.includes('"put"'));
    expect(puts.every((l) => l.includes(account.ghostId) && !l.includes(ghost.ghostId))).toBe(true);
    expect(log.split('\n').filter((l) => l.includes(ghost.ghostId)).every((l) => l.includes('"issue"'))).toBe(true);
    await s.b.stop();
  });

  it('refuses a token spent twice, also after a restart, and a forged token', async () => {
    const s = await setup();
    const ghost = await Identity.fromSeed(new Uint8Array(32).fill(2));
    const a1 = await Identity.fromSeed(new Uint8Array(32).fill(3));
    const a2 = await Identity.fromSeed(new Uint8Array(32).fill(4));
    const { tokens } = await s.issue(ghost, 1);
    expect((await s.post('redeem', await signStorageRedeem(a1, tokens))).status).toBe(200);
    expect((await s.post('redeem', await signStorageRedeem(a2, tokens))).status).toBe(409);
    expect((await s.post('redeem', await signStorageRedeem(a2, [tokens[0]!, tokens[0]!]))).status).toBe(409);
    const forged = { nonce: tokens[0]!.nonce.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')), sig: tokens[0]!.sig };
    expect((await s.post('redeem', await signStorageRedeem(a2, [forged]))).status).toBe(400);
    await s.b.stop();
    const again = new StorageBroker({ dir: s.dir, port: 0, cold: memoryCold(), freeBytes: 3 * T, segmentBytes: 1 << 20, flushAfterMs: 60_000 });
    await again.start();
    const base = `http://127.0.0.1:${again.port}`;
    expect(again.tokenKey().id).toBe(s.key.id); // the key survives a restart
    expect((await fetch(`${base}/storage/redeem`, { method: 'POST', body: JSON.stringify(await signStorageRedeem(a2, tokens)) })).status).toBe(409);
    await again.stop();
  });

  it('an account has no free bytes of its own; an old client signing with its Ghost ID still works until the window ends', async () => {
    const s = await setup(Date.now() + 60_000);
    const ghost = await Identity.fromSeed(new Uint8Array(32).fill(5));
    const account = await Identity.fromSeed(new Uint8Array(32).fill(6));
    const { tokens } = await s.issue(ghost, 1);
    await s.post('redeem', await signStorageRedeem(account, tokens));
    expect((await s.put(account, await blocks(7, 6, 200_000))).status).toBe(402); // 1.2 MB on 1 MB of tokens
    // the old way: its free bytes less the token it took (3 MB − 1 MB)
    expect((await s.put(ghost, await blocks(8, 10, 200_000))).status).toBe(200);
    expect((await s.put(ghost, await blocks(9, 1, 200_000))).status).toBe(402);
    await s.b.stop();
  });

  it('after the window a Ghost ID signing puts itself gets no free bytes', async () => {
    const s = await setup(Date.now() - 1);
    const ghost = await Identity.fromSeed(new Uint8Array(32).fill(7));
    expect((await s.put(ghost, await blocks(10, 1, 1000))).status).toBe(402);
    expect((await s.issue(ghost, 3)).r.status).toBe(200); // tokens still come
    await s.b.stop();
  });
});
