import { describe, expect, it } from 'vitest';
import { Identity } from '../identity';
import { cidOf } from '../cid';
import { StorageLedger, TESTNET_FREE_BYTES, quoteStorage, signStorageBuy, signStoragePut, storageRequestProblem } from '../storageQuota';

const seed = (n: number): Uint8Array => new Uint8Array(32).fill(n);

describe('storage requests', () => {
  it('a Ghost ID signs which blocks it stores; the broker checks the signature, the blocks and the time', async () => {
    const id = await Identity.fromSeed(seed(1));
    const blocks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])];
    const cids = await Promise.all(blocks.map((b) => cidOf(b)));
    const now = 1_800_000_000_000;
    const req = await signStoragePut(id, cids.map((cid, i) => ({ cid, size: blocks[i]!.length })), now);

    expect(await storageRequestProblem(req, 'storage_put', now + 1000)).toBeNull();
    expect(await storageRequestProblem(req, 'storage_put', now + 11 * 60_000)).toMatch(/too old/);
    expect(await storageRequestProblem({ ...req, body: { ...req.body, at: now + 1 } }, 'storage_put', now)).toMatch(/signature/);
    const other = await Identity.fromSeed(seed(2));
    expect(await storageRequestProblem({ ...req, signer: other.ghostId }, 'storage_put', now)).toMatch(/signature/);
    expect(await storageRequestProblem(req, 'storage_usage', now)).toMatch(/not a storage/);
    expect(await storageRequestProblem(null, 'storage_put', now)).toMatch(/not a storage/);
    const cold = await signStoragePut(id, [{ cid: cids[0]!, size: 3 }], now, 'cold');
    expect(cold.body.tier).toBe('cold');
    expect(await storageRequestProblem(cold, 'storage_put', now)).toBeNull();
    const bad = await signStoragePut(id, [{ cid: cids[0]!, size: 3 }], now, 'warm' as never);
    expect(await storageRequestProblem(bad, 'storage_put', now)).toMatch(/tier/);
  });
});

describe('storage ledger', () => {
  const ref = (n: number, size: number) => ({ cid: `bafkrei${String(n).padStart(52, 'a').replace(/[^a-z2-7]/g, 'a')}`, size });
  const A = 'a'.repeat(52);
  const B = 'b'.repeat(52);

  it('gives each Ghost ID 10 MB free on the testnet and refuses a put that would go past it', () => {
    const l = new StorageLedger({ freeBytes: TESTNET_FREE_BYTES });
    expect(TESTNET_FREE_BYTES).toBe(10_000_000);
    const first = l.admit(A, [ref(1, 6_000_000)]);
    expect(first).toMatchObject({ ok: true, addedBytes: 6_000_000 });
    const over = l.admit(A, [ref(2, 3_000_000), ref(3, 2_000_000)]);
    expect(over).toEqual({ ok: false, reason: 'quota', usedBytes: 6_000_000, quotaBytes: 10_000_000, needBytes: 5_000_000 });
    expect(l.usage(A)).toMatchObject({ usedBytes: 6_000_000, quotaBytes: 10_000_000, blocks: 1 });
    expect(l.usage(B)).toMatchObject({ usedBytes: 0, quotaBytes: 10_000_000, blocks: 0 });
  });

  it('counts a block once per person however often it is sent, and frees it on drop', () => {
    const l = new StorageLedger({ freeBytes: 1000 });
    expect(l.admit(A, [ref(1, 400)])).toMatchObject({ ok: true, addedBytes: 400 });
    expect(l.admit(A, [ref(1, 400), ref(2, 500)])).toMatchObject({ ok: true, addedBytes: 500, added: [ref(2, 500)] });
    expect(l.usage(A).usedBytes).toBe(900);
    expect(l.drop(A, [ref(1, 0).cid, ref(9, 0).cid])).toBe(400);
    expect(l.usage(A)).toMatchObject({ usedBytes: 500, blocks: 1 });
    expect(l.admit(A, [ref(3, 500)])).toMatchObject({ ok: true });
  });

  it('knows how many people still keep a block, so the broker deletes only what nobody keeps', () => {
    const l = new StorageLedger({ freeBytes: 1000 });
    l.admit(A, [ref(1, 100)]);
    l.admit(B, [ref(1, 100)]);
    expect(l.holders(ref(1, 0).cid)).toBe(2);
    l.drop(A, [ref(1, 0).cid]);
    expect(l.holders(ref(1, 0).cid)).toBe(1);
    l.drop(B, [ref(1, 0).cid]);
    expect(l.holders(ref(1, 0).cid)).toBe(0);
  });

  it('raises a quota by bought space, and rebuilds the same state from its event log after a restart', () => {
    const l = new StorageLedger({ freeBytes: 1000 });
    l.grant(A, 5000, 'tx:0xabc');
    expect(l.usage(A)).toMatchObject({ quotaBytes: 6000, purchasedBytes: 5000 });
    l.admit(A, [ref(1, 4000), ref(2, 1500)]);
    l.drop(A, [ref(2, 0).cid]);
    const again = StorageLedger.replay(l.events(), { freeBytes: 1000 });
    expect(again.usage(A)).toEqual(l.usage(A));
    expect(again.usage(A)).toEqual({ usedBytes: 4000, hotBytes: 4000, coldOnlyBytes: 0, quotaBytes: 6000, freeBytes: 1000, purchasedBytes: 5000, blocks: 1 });
    expect(() => l.grant(A, 10, 'tx:0xabc')).toThrow(/already/);
  });
});

describe('buying space', () => {
  const A = 'a'.repeat(52);
  const ref = (n: number, size: number) => ({ cid: `bafkrei${String(n).padStart(52, 'a').replace(/[^a-z2-7]/g, 'a')}`, size });
  const DAY = 86_400_000;

  it('prices space in test DRIVE at the owner’s rates, the 3.69% fee on top, at least 1 test DRIVE', () => {
    // hot $0.019 per GB-month, test DRIVE at a nominal $0.01: the pool gets the price, the fee wallet 3.69% of the payment
    expect(quoteStorage('hot', 1e9, 1)).toMatchObject({ netUnits: 1900000000000000000n, grossUnits: 1972796179005295401n, usd: 0.019 });
    expect(quoteStorage('hot', 1e9, 12).grossUnits).toBe(23673554148063544804n);
    // cold $6.90 per TiB-month: 1 GB for a month is under a cent, so it costs the minimum the facilitator settles
    expect(quoteStorage('cold', 1e9, 1)).toMatchObject({ netUnits: 627551344223320485n, grossUnits: 1000000000000000000n });
    expect(quoteStorage('cold', 100e9, 12).grossUnits).toBe(781914248850570637519n);
    expect(() => quoteStorage('hot', 0, 1)).toThrow();
    expect(() => quoteStorage('hot', 1e9, 0)).toThrow();
  });

  it('a Ghost ID signs what it buys; the broker refuses a plan outside the limits', async () => {
    const id = await Identity.fromSeed(seed(4));
    const now = 1_800_000_000_000;
    expect(await storageRequestProblem(await signStorageBuy(id, { tier: 'hot', bytes: 1e9, months: 1 }, now), 'storage_buy', now)).toBeNull();
    expect(await storageRequestProblem(await signStorageBuy(id, { tier: 'hot', bytes: 1e6, months: 1 }, now), 'storage_buy', now)).toMatch(/100 MB/);
    expect(await storageRequestProblem(await signStorageBuy(id, { tier: 'cold', bytes: 1e9, months: 40 }, now), 'storage_buy', now)).toMatch(/months/);
    expect(await storageRequestProblem(await signStorageBuy(id, { tier: 'warm' as never, bytes: 1e9, months: 1 }, now), 'storage_buy', now)).toMatch(/tier/);
  });

  it('bought hot space holds anything, bought cold space only cold blocks, and both end when their term does', () => {
    let now = 1_800_000_000_000;
    const l = new StorageLedger({ freeBytes: 1000, now: () => now });
    l.grant(A, 5000, 'tx:cold', { tier: 'cold', until: now + 30 * DAY });
    expect(l.usage(A)).toMatchObject({ quotaBytes: 6000, purchasedBytes: 5000 });
    // hot blocks fit only in the free part
    expect(l.admit(A, [ref(1, 1500)], 'hot')).toMatchObject({ ok: false, reason: 'quota' });
    expect(l.admit(A, [ref(1, 800)], 'hot')).toMatchObject({ ok: true });
    expect(l.admit(A, [ref(2, 4500)], 'cold')).toMatchObject({ ok: true });
    expect(l.admit(A, [ref(3, 800)], 'cold')).toMatchObject({ ok: false, reason: 'quota' });
    l.grant(A, 2000, 'tx:hot', { tier: 'hot', until: now + 365 * DAY });
    expect(l.admit(A, [ref(4, 1500)], 'hot')).toMatchObject({ ok: true });
    // the cold term ends: the quota falls back, nothing kept is lost, new blocks wait for space
    now += 31 * DAY;
    expect(l.usage(A)).toMatchObject({ quotaBytes: 3000, purchasedBytes: 2000, usedBytes: 6800, blocks: 3 });
    expect(l.admit(A, [ref(5, 10)], 'cold')).toMatchObject({ ok: false });
    const again = StorageLedger.replay(l.events(), { freeBytes: 1000, now: () => now });
    expect(again.usage(A)).toEqual(l.usage(A));
  });
});

describe('storage ledger malformed blocks', () => {
  it('a negative block size is refused, not taken as quota credit', () => {
    const l = new StorageLedger({ freeBytes: 100 });
    const id = 'a'.repeat(52);
    const cid = 'bafkrei' + 'a'.repeat(52);
    expect(() => l.admit(id, [{ cid, size: -1000 }])).toThrow(/malformed/);
    expect(() => l.admit(id, [{ cid, size: 0 }])).toThrow(/malformed/);
    expect(() => l.admit(id, [{ cid, size: Number.NaN }])).toThrow(/malformed/);
    expect(l.usage(id)).toMatchObject({ usedBytes: 0, blocks: 0 });
    expect(l.admit(id, [{ cid, size: 1000 }])).toMatchObject({ ok: false, reason: 'quota' });
    expect(() => StorageLedger.replay([{ t: 'put', owner: id, blocks: [{ cid, size: -1 }] }], { freeBytes: 100 })).toThrow(/malformed/);
    expect(() => l.grant(id, 100, 'tx:nan', { until: Number.NaN })).toThrow(/real time/);
    expect(l.spent('tx:nan')).toBe(false);
  });
});
