import { describe, expect, it } from 'vitest';
import { DealIntake, TEMPORARY_REFUSAL_MS, parseOfferReply, parsePreflightReply } from '../offers.js';
import { GasWatch } from '../providerGas.js';
import { serialized } from '../accountQueue.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIN_RETRY_MS, ShardKeeper, keeperRunning, refusalWait } from '../replacement.js';
import { leaveRetryMark, retryProblem, takeRetryMark } from '../retryMark.js';

const HOUR = 3_600_000;

describe('refusalWait: how long a refusing provider is left alone', () => {
  it('a hard refusal (no retry hint) waits the full cooldown', () => {
    expect(refusalWait(HOUR, undefined)).toBe(HOUR);
    expect(refusalWait(HOUR, 'soon')).toBe(HOUR);
    expect(refusalWait(HOUR, -5)).toBe(HOUR);
    expect(refusalWait(HOUR, Number.NaN)).toBe(HOUR);
  });
  it('a temporary refusal waits what the provider asks, within [MIN_RETRY_MS, cooldown]', () => {
    expect(refusalWait(HOUR, TEMPORARY_REFUSAL_MS)).toBe(TEMPORARY_REFUSAL_MS);
    expect(refusalWait(HOUR, 1_000)).toBe(MIN_RETRY_MS); // a provider cannot make the owner pay for an offer every pass
    expect(refusalWait(HOUR, 10 * HOUR)).toBe(HOUR);
    expect(refusalWait(HOUR, 1_000, 1)).toBe(1_000); // tests shorten the floor
  });
});

describe('DealIntake: a gas-runway refusal names a short retry', () => {
  const ESCROW = '0x00000000000000000000000000000000000000e5';
  const provider = '0x00000000000000000000000000000000000000aa';
  const deal = [ESCROW, provider, ESCROW, `0x${'11'.repeat(32)}`, 10n, 4n, 300n, 0n, 10n ** 24n, 0n, 0n, 0n, 0, 0, 8] as const;
  const make = (gas: string | null) => new DealIntake({
    node: {} as never,
    service: { dealIds: [], local: { has: async () => false }, prepare: async () => { throw new Error('peer unreachable'); } } as never,
    publicClient: { readContract: async ({ functionName }: { functionName: string }) => (functionName === 'BLOCK_SECONDS' ? 2n : deal) } as never,
    walletClient: { account: { address: provider } } as never, escrow: ESCROW, acceptedTokens: [ESCROW],
    gasRefusal: () => gas,
  });
  const offer = JSON.stringify({ v: 1, escrow: ESCROW, dealId: '7', cap: 'drive3:x' });

  it('not enough gas → refused with retryAfterMs, so the owner asks again after a top-up', async () => {
    const r = await make('not enough gas: with this deal the wallet proves for 0.6 h, below 72 h; top it up first').consider(offer);
    expect(r.accepted).toBe(false);
    expect(r.retryAfterMs).toBe(TEMPORARY_REFUSAL_MS);
  });
  it('a fetch that failed is temporary too; a hard refusal (bad token) carries no retry', async () => {
    expect((await make(null).consider(offer)).retryAfterMs).toBe(TEMPORARY_REFUSAL_MS);
    const trap = new DealIntake({
      node: {} as never, service: { dealIds: [] } as never,
      publicClient: { readContract: async ({ functionName }: { functionName: string }) => (functionName === 'BLOCK_SECONDS' ? 2n : [ESCROW, provider, '0x00000000000000000000000000000000000000bb', ...deal.slice(3)]) } as never,
      walletClient: { account: { address: provider } } as never, escrow: ESCROW, acceptedTokens: [ESCROW],
    });
    const hard = await trap.consider(offer);
    expect(hard.reason).toMatch(/not accepted/);
    expect(hard.retryAfterMs).toBeUndefined();
  });
});

describe('owner side: refusal memory and `owner retry`', () => {
  type Internals = { noteRefusal(a: string, retry?: number): number; refusedUntil: Map<string, number>; clearRefusals(now?: number): number | null };
  const keeper = () => new ShardKeeper({ sets: [] } as never) as unknown as Internals;

  it('no answer from a provider is a temporary refusal: asked again in 10 min, not the hour', () => {
    const k = keeper();
    const until = k.noteRefusal('0xAA', TEMPORARY_REFUSAL_MS);
    expect(until - Date.now()).toBeGreaterThan(TEMPORARY_REFUSAL_MS - 1_000);
    expect(until - Date.now()).toBeLessThanOrEqual(TEMPORARY_REFUSAL_MS);
  });

  it('a retry hint under the floor is raised to MIN_RETRY_MS', () => {
    const until = keeper().noteRefusal('0xAA', 1_000);
    expect(until - Date.now()).toBeGreaterThan(MIN_RETRY_MS - 1_000);
  });

  it('clearing forgets a hard refusal, counts only the ones still waiting, and is limited to once a minute', () => {
    const k = keeper();
    k.noteRefusal('0xAA'); // hard: the hour
    k.refusedUntil.set('0xbb', Date.now() - 1); // already over
    expect(k.clearRefusals()).toBe(1);
    expect(k.refusedUntil.size).toBe(0);
    k.noteRefusal('0xAA');
    expect(k.clearRefusals()).toBeNull(); // under a minute after the last clear
    expect(k.refusedUntil.size).toBe(1);
    expect(k.clearRefusals(Date.now() + 61_000)).toBe(1);
  });

  it('the retry mark is taken once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-retry-'));
    expect(await takeRetryMark(dir)).toBe(false);
    await leaveRetryMark(dir);
    expect(await takeRetryMark(dir)).toBe(true);
    expect(await takeRetryMark(dir)).toBe(false);
  });
});

describe('DealIntake.preflight: the free question before any transaction', () => {
  const ESCROW = '0x00000000000000000000000000000000000000e5';
  const TOKEN = '0x00000000000000000000000000000000000000c0';
  let refreshed = 0;
  const make = (gas: string | null) => new DealIntake({
    node: {} as never, service: { dealIds: [] } as never,
    publicClient: { readContract: async () => 2n } as never, // BLOCK_SECONDS: drand on, epochs in seconds
    walletClient: { account: { address: '0x00000000000000000000000000000000000000aa' } } as never, escrow: ESCROW, acceptedTokens: [TOKEN],
    minPricePerGiBEpoch: 1n, gasRefusal: () => gas, refreshGas: async () => { refreshed++; },
  });
  const q = (over: Record<string, unknown> = {}) => JSON.stringify({
    v: 1, escrow: ESCROW, token: TOKEN, segmentCount: 1024, epochs: '120', epochBlocks: '21600', challenges: 16, pricePerEpoch: '5', stake: '0', ...over,
  });

  it('yes when the terms pass, after re-reading the wallet', async () => {
    refreshed = 0;
    expect(await make(null).preflight(q())).toEqual({ ok: true });
    expect(refreshed).toBe(1);
  });
  it('a gas no names a retry; a hard no does not', async () => {
    const gas = await make('not enough gas: 2.5 h, below 72 h').preflight(q());
    expect(gas.ok).toBe(false);
    expect(gas.retryAfterMs).toBe(TEMPORARY_REFUSAL_MS);
    const token = await make(null).preflight(q({ token: '0x00000000000000000000000000000000000000bb' }));
    expect(token.ok).toBe(false);
    expect(token.retryAfterMs).toBeUndefined();
    expect((await make(null).preflight(q({ challenges: 99 }))).reason).toMatch(/challenges/);
    expect((await make(null).preflight('{nope')).reason).toBe('malformed preflight');
  });
});

describe('hostile or broken providers, read-only gas refresh, accept recheck', () => {
  it('a malformed preflight reply (null, 1, "x", garbage) is a temporary no, never a throw', () => {
    for (const raw of [null, 1, 'x', '"x"', 'null', '1', '{"ok":"yes"}', JSON.stringify({ ok: false, retryAfterMs: -1 })]) {
      const r = parsePreflightReply(raw);
      expect(r.ok).toBe(false);
      expect(r.retryAfterMs).toBe(TEMPORARY_REFUSAL_MS);
    }
    expect(parsePreflightReply('{"ok":true}')).toEqual({ ok: true });
    expect(parsePreflightReply({ ok: true, reason: 'r'.repeat(501) }).reason).toHaveLength(500); // cut, not rejected
    expect(parsePreflightReply({ ok: false, reason: 'gas', retryAfterMs: 1 })).toEqual({ ok: false, reason: 'gas', retryAfterMs: 1 });
  });

  it('preflights are limited per peer (6 a minute), and no number of other peers locks a real owner out', () => {
    const intake = new DealIntake({ node: {} as never, service: {} as never, publicClient: {} as never, walletClient: { account: { address: '0x00000000000000000000000000000000000000aa' } } as never, escrow: '0x00000000000000000000000000000000000000e5', acceptedTokens: [] });
    for (let i = 0; i < 6; i++) expect(intake.allowPreflight('a', i)).toBe(true); // one owner, several files in a pass
    expect(intake.allowPreflight('a', 10)).toBe(false);
    expect(intake.allowPreflight('a', 60_000)).toBe(true); // the first one left the window
    for (let i = 0; i < 5_000; i++) intake.allowPreflight(`sybil${i}`, 60_000);
    expect(intake.allowPreflight('owner', 60_000)).toBe(true);
  });

  it('the same question within 15 s is answered from the cache (one wallet read)', async () => {
    let refreshed = 0;
    const intake = new DealIntake({
      node: {} as never, service: { dealIds: [] } as never, publicClient: { readContract: async () => 2n } as never,
      walletClient: { account: { address: '0x00000000000000000000000000000000000000aa' } } as never, escrow: '0x00000000000000000000000000000000000000e5',
      acceptedTokens: ['0x00000000000000000000000000000000000000c0'], refreshGas: async () => { refreshed++; },
    });
    const q = JSON.stringify({ v: 1, escrow: '0x00000000000000000000000000000000000000e5', token: '0x00000000000000000000000000000000000000c0', segmentCount: 1024, epochs: '120', epochBlocks: '21600', challenges: 16, pricePerEpoch: '5', stake: '0' });
    const answers = await Promise.all(Array.from({ length: 50 }, () => intake.preflight(q)));
    expect(answers.every((a) => a.ok)).toBe(true);
    expect(refreshed).toBeLessThanOrEqual(50);
    await intake.preflight(q);
    const before = refreshed;
    for (let i = 0; i < 100; i++) await intake.preflight(q);
    expect(refreshed).toBe(before);
  });

  it('concurrent refreshes share one reading, and a refresh never sends a top-up', async () => {
    let reads = 0;
    let sends = 0;
    const gas = new GasWatch({
      publicClient: { getBalance: async () => { reads++; await new Promise((r) => setTimeout(r, 20)); return 1n; }, getGasPrice: async () => 1_000_000_000n, waitForTransactionReceipt: async () => ({}) } as never,
      wallet: '0x00000000000000000000000000000000000000aa',
      commitments: () => [{ segmentCount: 1024, challenges: 16, epochSeconds: 120 } as never], // low: 1 wei proves nothing
      funder: { account: { address: '0x00000000000000000000000000000000000000ff' }, sendTransaction: async () => { sends++; return '0x1'; } } as never,
    });
    const all = await Promise.all(Array.from({ length: 10 }, () => gas.refresh(0)));
    expect(reads).toBe(1);
    expect(all.every((s) => s.low && s.balanceWei === "1")).toBe(true);
    expect(sends).toBe(0);
    await gas.check(); // the timer's own check may top up
    expect(sends).toBe(1);
  });

  it('a refresh never waits for a top-up in flight, and a check started during a refresh still tops up', async () => {
    let release!: () => void;
    let sends = 0;
    const gas = new GasWatch({
      publicClient: {
        getBalance: async () => 1n, getGasPrice: async () => 1_000_000_000n,
        waitForTransactionReceipt: () => new Promise((r) => { release = () => r({}); }),
      } as never,
      wallet: '0x00000000000000000000000000000000000000aa',
      commitments: () => [{ segmentCount: 1024, challenges: 16, epochSeconds: 120 } as never],
      funder: { account: { address: '0x00000000000000000000000000000000000000ff' }, sendTransaction: async () => { sends++; return '0x1'; } } as never,
    });
    const topping = gas.check();
    await new Promise((r) => setTimeout(r, 10));
    expect(sends).toBe(1); // the top-up is waiting for its receipt
    const fresh = await Promise.race([gas.refresh(0), new Promise((r) => setTimeout(() => r('blocked'), 200))]);
    expect(fresh).not.toBe('blocked');
    release();
    await topping;

    // a refresh's read in flight: a check joins the read, then still sends its top-up (the hour since the last passed)
    const gas2 = new GasWatch({
      publicClient: { getBalance: async () => { await new Promise((r) => setTimeout(r, 30)); return 1n; }, getGasPrice: async () => 1_000_000_000n, waitForTransactionReceipt: async () => ({}) } as never,
      wallet: '0x00000000000000000000000000000000000000aa',
      commitments: () => [{ segmentCount: 1024, challenges: 16, epochSeconds: 120 } as never],
      funder: { account: { address: '0x00000000000000000000000000000000000000ff' }, sendTransaction: async () => { sends++; return '0x2'; } } as never,
    });
    sends = 0;
    const r = gas2.refresh(0);
    await gas2.check();
    await r;
    expect(sends).toBe(1);
  });

  it('an accept that was sent is followed until it settles: Active is served; only dropped or reverted is refused', async () => {
    const provider = '0x00000000000000000000000000000000000000aa';
    const at = (status: number) => [provider, provider, provider, `0x${'11'.repeat(32)}`, 10n, 4n, 300n, 0n, 0n, 0n, 0n, 0n, 0, status, 8] as const;
    const notFound = () => Object.assign(new Error('Transaction could not be found'), { name: 'TransactionNotFoundError' });
    const follow = (o: { statuses: (number | 'err')[]; receipt?: (n: number) => unknown; known?: (n: number) => boolean; count?: (n: number) => number; droppedMs?: number; nonce?: number }) => {
      let reads = 0;
      let polls = 0;
      const intake = new DealIntake({
        node: {} as never, service: {} as never, walletClient: { account: { address: provider } } as never,
        publicClient: {
          readContract: async () => { const s = o.statuses[Math.min(reads++, o.statuses.length - 1)]!; if (s === 'err') throw new Error('rpc down'); return at(s); },
          getTransactionReceipt: async () => { const r = o.receipt?.(polls++); if (!r) throw Object.assign(new Error('not found'), { name: 'TransactionReceiptNotFoundError' }); return r; },
          getTransaction: async () => { if (o.known?.(polls) ?? true) return { nonce: 5 }; throw notFound(); },
          getTransactionCount: async () => o.count?.(polls) ?? 5,
        } as never,
        escrow: '0x00000000000000000000000000000000000000e5', acceptedTokens: [], acceptRecheckMs: 1, acceptPatienceMs: 3_000,
        acceptDroppedMs: o.droppedMs ?? 600_000,
      });
      return intake.acceptOutcome(7n, '0x01', o.nonce);
    };
    // pending for a while (Open), then mined: served
    expect(await follow({ statuses: [0, 0, 0, 0, 1], receipt: (n) => (n >= 3 ? { status: 'success' } : null) })).toBe('active');
    // read errors are retried, never a refusal
    expect(await follow({ statuses: ['err', 'err', 'err', 1] })).toBe('active');
    // unknown to the node for a while (35 s of reads in the old code) but the nonce has not moved: it keeps waiting
    expect(await follow({ statuses: [0, 0, 0, 0, 0, 0, 0, 1], receipt: () => null, known: () => false, nonce: 5 })).toBe('active');
    // mined but reverted, deal not Active: refused
    expect(await follow({ statuses: [0], receipt: () => ({ status: 'reverted' }) })).toBe('reverted');
    // another transaction took its nonce (the count moved past it) and no receipt: dropped
    expect(await follow({ statuses: [0], receipt: () => null, known: (n) => n < 2, count: (n) => (n < 3 ? 5 : 6) })).toBe('dropped');
    // not known to the node for the whole drop window: dropped
    expect(await follow({ statuses: [0], receipt: () => null, known: () => false, droppedMs: 30 })).toBe('dropped');
  });

  it('`owner retry` fails clearly with no daemon or no keeper', () => {
    expect(retryProblem(null)).toMatch(/no daemon/);
    expect(retryProblem({})).toMatch(/keeps no pins/);
    expect(retryProblem({ keeper: { running: false } })).toMatch(/keeps no pins/);
    expect(retryProblem({ keeper: { running: true } })).toBeNull();
  });

  it('a keeper reports itself running only between start and stop', () => {
    const k = new ShardKeeper({ sets: [], intervalMs: 3_600_000 } as never);
    expect(keeperRunning()).toBe(false);
    k.start();
    expect(keeperRunning()).toBe(true);
    k.stop();
    expect(keeperRunning()).toBe(false);
  });

  it('the refusal memory and the wallet cap are saved and survive a restart', async () => {
    const saved: unknown[] = [];
    type K = { noteRefusal(a: string, retry?: number): number; memory(): { refusedUntil: Record<string, number>; walletsSpent: Record<string, number[]> } };
    const k1 = new ShardKeeper({ sets: [], saveMemory: async (m: unknown) => { saved.push(m); } } as never) as unknown as K;
    k1.noteRefusal('0xAbC');
    await new Promise((r) => setTimeout(r, 0));
    expect(saved.length).toBe(1);
    const mem = k1.memory();
    expect(Object.keys(mem.refusedUntil)).toEqual(['0xabc']);
    const t = Date.now();
    const k2 = new ShardKeeper({ sets: [], memory: { refusedUntil: { ...mem.refusedUntil, '0xold': t - 1 }, walletsSpent: { 'set|0xabc': [t - 1000, t - 25 * 3_600_000] } } } as never) as unknown as K & { clearRefusals(now?: number): number | null };
    expect(k2.memory().refusedUntil).toEqual(mem.refusedUntil); // the expired one is dropped
    expect(k2.memory().walletsSpent).toEqual({ 'set|0xabc': [t - 1000] }); // a wallet tied over 24 h ago no longer counts
    k2.clearRefusals(); // `owner retry` clears the cap too
    expect(k2.memory().walletsSpent).toEqual({});
  });

  it('sends from one account run one at a time (the keeper and the deal-wallet pool share the queue)', async () => {
    const order: string[] = [];
    const job = (name: string, ms: number) => serialized('0xMAIN', async () => { order.push(`${name}+`); await new Promise((r) => setTimeout(r, ms)); order.push(`${name}-`); });
    await Promise.all([job('createDeal', 20), job('topUp', 1), serialized('0xmain', async () => { order.push('withdraw'); })]);
    expect(order).toEqual(['createDeal+', 'createDeal-', 'topUp+', 'topUp-', 'withdraw']);
  });

  it('a cached preflight answer is per asking peer and dropped when the wallet or the deals change', async () => {
    let refreshed = 0;
    let balance = '1';
    const dealIds: bigint[] = [];
    let gasNo: string | null = 'not enough gas';
    const intake = new DealIntake({
      node: {} as never, service: { dealIds } as never, publicClient: { readContract: async () => 2n } as never,
      walletClient: { account: { address: '0x00000000000000000000000000000000000000aa' } } as never, escrow: '0x00000000000000000000000000000000000000e5',
      acceptedTokens: ['0x00000000000000000000000000000000000000c0'], refreshGas: async () => { refreshed++; },
      gasRefusal: () => gasNo, gasStamp: () => balance,
    });
    const q = JSON.stringify({ v: 1, escrow: '0x00000000000000000000000000000000000000e5', token: '0x00000000000000000000000000000000000000c0', segmentCount: 1024, epochs: '120', epochBlocks: '21600', challenges: 16, pricePerEpoch: '5', stake: '0' });
    expect((await intake.preflight(q, 'owner')).ok).toBe(false);
    expect((await intake.preflight(q, 'owner')).ok).toBe(false);
    expect(refreshed).toBe(1); // cached for that peer
    await intake.preflight(q, 'other');
    expect(refreshed).toBe(2); // another peer gets its own answer
    gasNo = null;
    balance = '2'; // topped up
    expect((await intake.preflight(q, 'owner')).ok).toBe(true);
    dealIds.push(9n); // a new deal changes the runway
    await intake.preflight(q, 'owner');
    expect(refreshed).toBe(4);
  });

  it('the daemon saving the refusal memory keeps a pin and an unpin the CLI wrote between ticks', async () => {
    const { mutateOwnerConfig, persistLiveSets, readOwnerConfig, writeOwnerConfig } = await import('../owner.js');
    const dir = await mkdtemp(join(tmpdir(), 'gd-memsave-'));
    const token = '0x00000000000000000000000000000000000000c0' as const;
    const set = (id: string) => ({ id, name: id, createdAt: 'x', layout: { k: 1, m: 0, stripes: [] } as never, terms: { epochs: 1n, epochBlocks: 30n, pricePerGiBEpoch: 1n, stake: 0n, challenges: 16, token }, deals: [] });
    const cfg = { rpcUrl: 'http://x', escrow: '0x00000000000000000000000000000000000000e5' as const, registry: '0x00000000000000000000000000000000000000e6' as const, token, sets: [set('A')] };
    await writeOwnerConfig(dir, cfg);
    const live = (await readOwnerConfig(dir))!.sets;
    type K = { noteRefusal(a: string): number };
    const saves: Promise<unknown>[] = [];
    const keeper = new ShardKeeper({ sets: live, saveMemory: (memory: unknown) => { const p = persistLiveSets(dir, live, cfg as never, () => ({ keeperMemory: memory as never })); saves.push(p); return p.then(() => undefined); } } as never) as unknown as K;
    await mutateOwnerConfig(dir, (c) => { c!.sets.push(set('B')); return { cfg: c!, out: undefined }; }); // `ghostdrive pin`
    await mutateOwnerConfig(dir, (c) => { c!.sets[0]!.paused = true; return { cfg: c!, out: undefined }; }); // `ghostdrive unpin A`
    keeper.noteRefusal('0xaa'); // a refusal: the memory is saved
    await Promise.all(saves);
    const after = (await readOwnerConfig(dir))!;
    expect(after.sets.map((x) => `${x.id}${x.paused ? '(paused)' : ''}`)).toEqual(['A(paused)', 'B']);
    expect(Object.keys(after.keeperMemory?.refusedUntil ?? {})).toEqual(['0xaa']);
  });

  it('an offer reply is validated: a retry hint counts only with a known temporary code', () => {
    expect(parseOfferReply('{"accepted":false,"reason":"gas","retryAfterMs":600000,"code":"gas"}')).toEqual({ accepted: false, reason: 'gas', retryAfterMs: 600000, code: 'gas' });
    expect(parseOfferReply({ accepted: false, reason: 'busy', retryAfterMs: 1 })).toEqual({ accepted: false, reason: 'busy' }); // hard
    expect(parseOfferReply({ accepted: false, retryAfterMs: 1, code: 'whatever' })).toEqual({ accepted: false });
    for (const bad of [null, 1, 'x', '{"accepted":"yes"}', { accepted: true, tx: 'nope' }]) expect(parseOfferReply(bad)).toBeNull();
    expect(parseOfferReply({ accepted: false, reason: 'r'.repeat(5_000) })?.reason).toHaveLength(500); // long: cut, not rejected
  });

  it('the provider names a temporary code with each passing refusal', async () => {
    const ESCROW = '0x00000000000000000000000000000000000000e5';
    const provider = '0x00000000000000000000000000000000000000aa';
    const deal = [ESCROW, provider, ESCROW, `0x${'11'.repeat(32)}`, 10n, 4n, 300n, 0n, 10n ** 24n, 0n, 0n, 0n, 0, 0, 8] as const;
    const make = (gas: string | null) => new DealIntake({
      node: {} as never,
      service: { dealIds: [], local: { has: async () => false }, prepare: async () => { throw new Error('peer unreachable'); } } as never,
      publicClient: { readContract: async ({ functionName }: { functionName: string }) => (functionName === 'BLOCK_SECONDS' ? 2n : deal) } as never,
      walletClient: { account: { address: provider } } as never, escrow: ESCROW, acceptedTokens: [ESCROW], gasRefusal: () => gas,
    });
    const offer = JSON.stringify({ v: 1, escrow: ESCROW, dealId: '7', cap: 'drive3:x' });
    expect((await make('not enough gas').consider(offer)).code).toBe('gas');
    expect((await make(null).consider(offer)).code).toBe('fetch');
  });

  it('pending cancels: a deal id that does not exist is dropped; a vault one without a payer is kept', async () => {
    const zero = '0x0000000000000000000000000000000000000000';
    const someone = '0x00000000000000000000000000000000000000bb';
    const deal = (provider: string) => [zero, provider, zero, `0x${'00'.repeat(32)}`, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0, 0, 0] as const;
    const k = new ShardKeeper({
      sets: [], escrow: '0x00000000000000000000000000000000000000e5', walletClient: { account: { address: someone } },
      publicClient: { readContract: async ({ args }: { args: [bigint] }) => (args[0] === 3n ? [`0x${'cc'.repeat(20)}`, ...deal(someone).slice(1)] : deal(args[0] === 1n ? zero : someone)) },
      memory: { refusedUntil: {}, walletsSpent: {}, pendingCancels: [
        { dealId: '1', setId: 's', index: 0, provider: someone }, // never existed: reads as zeros
        { dealId: '2', setId: 's', index: 1, provider: someone, vault: true }, // Open, but this node has no payer now
        { dealId: '3', setId: 's', index: 2, provider: someone }, // a deal another wallet owns: never touched
      ] },
    } as never);
    await k.tick();
    expect(k.memory().pendingCancels).toEqual([{ dealId: '2', setId: 's', index: 1, provider: someone, vault: true }]);
  });

  it("one token's failed refund read does not keep another token's refund locked", async () => {
    const bad = '0x00000000000000000000000000000000000000b1';
    const good = '0x00000000000000000000000000000000000000b2';
    const events: { kind: string; detail: string }[] = [];
    const sent: string[] = [];
    const k = new ShardKeeper({
      sets: [{ terms: { token: bad }, deals: [] }, { terms: { token: good }, deals: [] }],
      escrow: '0x00000000000000000000000000000000000000e5',
      walletClient: { account: { address: '0x00000000000000000000000000000000000000aa' }, chain: undefined,
        writeContract: async ({ args }: { args: [string] }) => { sent.push(args[0]); return '0x01'; } },
      publicClient: { readContract: async ({ args }: { args: [string, string] }) => { if (args[0] === bad) throw new Error('rpc down'); return 5n; },
        waitForTransactionReceipt: async () => ({ status: 'success' }) },
      onEvent: (e: { kind: string; detail: string }) => events.push(e),
    } as never) as unknown as { withdrawOwed(): Promise<void> };
    await k.withdrawOwed();
    expect(sent).toEqual([good]); // the good token's withdraw still went
    expect(events.some((e) => e.kind === 'error' && e.detail.includes(bad))).toBe(true);
  });

  it('`owner setup` to another escrow or token forgets the keeper memory; the same escrow keeps it', async () => {
    const { memoryForEscrow } = await import('../owner.js');
    const memory = { refusedUntil: { '0xaa': Date.now() + 1e6 }, walletsSpent: {}, pendingCancels: [{ dealId: '7', setId: 's', index: 0, provider: '0xaa' }] };
    const cfg = { escrow: '0x00000000000000000000000000000000000000e1', token: '0x00000000000000000000000000000000000000c0', keeperMemory: memory } as const;
    expect(memoryForEscrow(cfg as never, '0x00000000000000000000000000000000000000E1', cfg.token)).toBe(memory);
    expect(memoryForEscrow(cfg as never, '0x00000000000000000000000000000000000000e2', cfg.token)).toBeUndefined();
    expect(memoryForEscrow(cfg as never, cfg.escrow, '0x00000000000000000000000000000000000000c1')).toBeUndefined();
  });
});
