import { afterAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { OWNER_LOCK, OwnerMovedError, daemonOwnerWriter, mutateOwnerConfig, ownerOnOff, persistLiveSets, setsForEscrow, readOwnerConfig, withOwnerLock, writeOwnerConfig, type OwnerConfig, type StoredSet } from '../owner.js';

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });
const fresh = async () => { const d = await mkdtemp(join(tmpdir(), 'gd-lock-')); dirs.push(d); return d; };
// the packages workspace has its own tsx; the repo root one is there only when the root dependencies are installed too
const TSX = [resolve(__dirname, '../../../node_modules/.bin/tsx'), resolve(__dirname, '../../../../node_modules/.bin/tsx')].find((p) => existsSync(p)) ?? 'tsx';
const WORKER = resolve(__dirname, 'fixtures/lockWorker.ts');
const PIN_WORKER = resolve(__dirname, 'fixtures/pinWorker.ts');
const OLD = new Date('2026-01-01T00:00:00Z');

/** Most holders at once in an enter/exit log. */
function maxHolders(log: string): number {
  const rows = log.trim().split('\n').map((l) => l.split(' ')).sort((a, b) => Number(a[2]) - Number(b[2]));
  let n = 0, most = 0;
  for (const [kind] of rows) { n += kind === 'enter' ? 1 : -1; most = Math.max(most, n); }
  return most;
}

describe('the owner lock across processes', () => {
  // three processes find a stale lock at once; before compare-and-delete one of them
  // deleted the lock another had just taken, and two held it together in about 1 trial in 5
  it('three processes taking over a stale lock at once never hold it together', async () => {
    for (let t = 0; t < 8; t++) {
      const dir = await fresh();
      const log = join(dir, 'log');
      await writeFile(log, '');
      await writeFile(join(dir, 'owner.lock'), '1 dead\n');
      await utimes(join(dir, 'owner.lock'), OLD, OLD);
      const at = Date.now() + 2_500;
      await Promise.all([1, 2, 3].map(() => new Promise<void>((done, fail) => {
        const p = spawn(TSX, [WORKER, dir, log, String(at)], { stdio: 'ignore' });
        p.on('error', fail);
        p.on('exit', (code) => (code === 0 ? done() : fail(new Error(`worker exited ${code}`))));
      })));
      const text = await readFile(log, 'utf8');
      expect(text.split('\n').filter((l) => l.startsWith('enter'))).toHaveLength(3);
      expect(maxHolders(text)).toBe(1);
    }
  }, 120_000);

  it('a holder deletes only its own lock', async () => {
    const dir = await fresh();
    const lock = join(dir, 'owner.lock');
    await withOwnerLock(dir, async () => {
      expect((await readFile(lock, 'utf8')).trim()).toMatch(/^\d+ [0-9a-f]{16}$/);
      await writeFile(lock, 'someone else\n'); // as if another process had taken it over
    });
    expect(await readFile(lock, 'utf8')).toBe('someone else\n'); // not ours: left alone
    await rm(lock);
    await withOwnerLock(dir, async () => undefined);
    await expect(stat(lock)).rejects.toMatchObject({ code: 'ENOENT' }); // ours: removed
  });

  it('a stale lock is taken over; a fresh one is waited for', async () => {
    const dir = await fresh();
    const lock = join(dir, 'owner.lock');
    await writeFile(lock, '1 dead\n');
    await utimes(lock, OLD, OLD);
    expect(await withOwnerLock(dir, async () => 'ran')).toBe('ran');
    await writeFile(lock, '1 alive\n');
    let ran = false;
    const waiting = withOwnerLock(dir, async () => { ran = true; });
    await new Promise((r) => setTimeout(r, 300));
    expect(ran).toBe(false);
    await rm(lock);
    await waiting;
    expect(ran).toBe(true);
  });

  it('a waiter outlasts a dead holder: it waits past the stale time and the takeover guard, then takes the lock', async () => {
    const saved = { ...OWNER_LOCK };
    OWNER_LOCK.staleMs = 300;
    try {
      const dir = await fresh();
      const lock = join(dir, 'owner.lock');
      // a holder that died just now (fresh lock) and a taker that died mid-takeover (fresh guard)
      await writeFile(lock, '1 dead\n');
      await writeFile(`${lock}.takeover`, '');
      const t0 = Date.now();
      expect(await withOwnerLock(dir, async () => 'ran')).toBe('ran');
      expect(Date.now() - t0).toBeGreaterThanOrEqual(300);
      // a live holder that keeps renewing: the waiter gives up, but only after more than stale + guard
      await writeFile(lock, '1 alive\n');
      const renew = setInterval(() => { void utimes(lock, new Date(), new Date()).catch(() => undefined); }, 50);
      const t1 = Date.now();
      await expect(withOwnerLock(dir, async () => 'never')).rejects.toThrow(/held by another ghostdrive process/);
      clearInterval(renew);
      expect(Date.now() - t1).toBeGreaterThan(2 * 300);
    } finally {
      Object.assign(OWNER_LOCK, saved);
    }
  }, 20_000);
});

describe('one writer of owner.json: the daemon never loses a pin or undoes an unpin', () => {
  const token = '0x00000000000000000000000000000000000000c0' as const;
  const set = (id: string): StoredSet => ({
    id, name: id, createdAt: 'x', layout: { k: 1, m: 0, stripes: [] } as never,
    terms: { epochs: 1n, epochBlocks: 30n, pricePerGiBEpoch: 1n, stake: 0n, challenges: 16, token }, deals: [],
  });
  const base = (): OwnerConfig => ({ rpcUrl: 'http://x', escrow: '0x00000000000000000000000000000000000000e5', registry: '0x00000000000000000000000000000000000000e6', token, sets: [set('A')] });

  // the daemon wrote its live sets, read at start, over a pin and an unpin the CLI wrote
  it('a CLI pin and unpin between two daemon writes survive the daemon\'s write', async () => {
    const dir = await fresh();
    await writeOwnerConfig(dir, base());
    const live = (await readOwnerConfig(dir))!.sets; // the daemon's sets, read at start
    await mutateOwnerConfig(dir, (cfg) => { cfg!.sets.push(set('B')); return { cfg: cfg!, out: undefined }; }); // `ghostdrive pin`
    await mutateOwnerConfig(dir, (cfg) => { cfg!.sets[0]!.paused = true; return { cfg: cfg!, out: undefined }; }); // `ghostdrive unpin A`
    live[0]!.deals.push({ index: 0, dealId: 7n, provider: null }); // the keeper placed a shard meanwhile
    const added = await persistLiveSets(dir, live, base(), () => ({ dealWallets: { next: 1, wallets: [] } }));
    const after = (await readOwnerConfig(dir))!;
    expect(after.sets.map((s) => `${s.id}${s.paused ? '(paused)' : ''}`)).toEqual(['A(paused)', 'B']);
    expect(after.sets[0]!.deals[0]!.dealId).toBe(7n); // the keeper's change landed too
    expect(after.dealWallets).toEqual({ next: 1, wallets: [] });
    expect(added.map((s) => s.id)).toEqual(['B']);
    expect(live[0]!.paused).toBe(true); // and the keeper stops placing it
  });

  it('two CLI processes and the daemon writing at once lose nothing', async () => {
    const dir = await fresh();
    await writeOwnerConfig(dir, base());
    const live = (await readOwnerConfig(dir))!.sets;
    const cli = (prefix: string) => new Promise<void>((done, fail) => {
      const p = spawn(TSX, [PIN_WORKER, dir, prefix, '15'], { stdio: 'ignore' });
      p.on('error', fail);
      p.on('exit', (code) => (code === 0 ? done() : fail(new Error(`worker exited ${code}`))));
    });
    let daemonWrites = 0;
    let stop = false;
    const daemon = (async () => { while (!stop) { await persistLiveSets(dir, live, base()); daemonWrites++; await new Promise((r) => setTimeout(r, 5)); } })();
    await Promise.all([cli('x'), cli('y')]);
    stop = true;
    await daemon;
    await persistLiveSets(dir, live, base());
    const ids = (await readOwnerConfig(dir))!.sets.map((s) => s.id).sort();
    expect(ids).toHaveLength(31);
    expect(new Set(ids).size).toBe(31);
    expect(daemonWrites).toBeGreaterThan(0);
  }, 120_000);

  // `owner setup` moved the escrow while the daemon ran; its persist wrote the old
  // escrow's deal ids back over the move
  it('after `owner setup` moved the escrow the daemon writes nothing and stops', async () => {
    const dir = await fresh();
    const placed = { ...set('A'), deals: [{ index: 0, dealId: 7n, provider: null }] };
    const cfg = { ...base(), escrow: '0x00000000000000000000000000000000000000e1' as const, sets: [placed] };
    await writeOwnerConfig(dir, cfg);
    const live = (await readOwnerConfig(dir))!.sets;
    const E2 = '0x00000000000000000000000000000000000000e2' as const;
    await mutateOwnerConfig(dir, (c) => { const { sets } = setsForEscrow(c!, E2, token); return { cfg: { ...c!, sets, escrow: E2 }, out: undefined }; });
    await expect(persistLiveSets(dir, live, cfg)).rejects.toBeInstanceOf(OwnerMovedError);
    const after = (await readOwnerConfig(dir))!;
    expect(after.escrow).toBe(E2);
    expect(after.sets[0]!.deals.map((d) => d.dealId)).toEqual([null]); // the move stands

    // the daemon's writer (cli.ts persist, pool save, refusal memory) says so once and then writes nothing
    const said: string[] = [];
    const writer = daemonOwnerWriter(dir, live, cfg, { moved: (m) => said.push(m) });
    await writer.write(() => ({ dealWallets: { next: 9, wallets: [] } }));
    await writer.write();
    expect(said).toEqual(['owner setup moved the escrow; restart the daemon']);
    expect(writer.stopped).toBe(true);
    expect((await readOwnerConfig(dir))!.dealWallets).toBeUndefined();
  });

  it('the daemon writer (persist, pool save, memory) keeps CLI pins and reports what it adopted', async () => {
    const dir = await fresh();
    await writeOwnerConfig(dir, base());
    const live = (await readOwnerConfig(dir))!.sets;
    const adopted: string[] = [];
    const writer = daemonOwnerWriter(dir, live, base(), { adopted: (xs) => adopted.push(...xs.map((x) => x.id)) });
    await mutateOwnerConfig(dir, (c) => { c!.sets.push(set('B')); return { cfg: c!, out: undefined }; });
    await writer.write(() => ({ dealWallets: { next: 2, wallets: [] } })); // the pool's save
    await mutateOwnerConfig(dir, (c) => { c!.sets[1]!.paused = true; return { cfg: c!, out: undefined }; });
    await writer.write(); // the keeper's persist
    const after = (await readOwnerConfig(dir))!;
    expect(after.sets.map((x) => `${x.id}${x.paused ? '(paused)' : ''}`)).toEqual(['A', 'B(paused)']);
    expect(after.dealWallets).toEqual({ next: 2, wallets: [] });
    expect(adopted).toEqual(['B']);
    expect(writer.stopped).toBe(false);
  });

  it('after a move nothing is spent: the keeper refuses every send and the deal-wallet pool tops nothing up', async () => {
    const { ShardKeeper, SpendingStoppedError } = await import('../replacement.js');
    const { DealWalletPool } = await import('../dealWallets.js');
    const dir = await fresh();
    await writeOwnerConfig(dir, base());
    const live = (await readOwnerConfig(dir))!.sets;
    const said: string[] = [];
    const owner = daemonOwnerWriter(dir, live, base(), { moved: (m) => said.push(m) });
    const canSpend = () => !owner.stopped;
    const main0 = { account: { address: '0x00000000000000000000000000000000000000f0' } };
    let sent = 0;
    const keeper = new ShardKeeper({ sets: [], canSpend, publicClient: { waitForTransactionReceipt: async () => ({ status: 'success' }) } } as never) as unknown as { send(wallet: { account: { address: string } }, fn: () => Promise<string>): Promise<string> };
    expect(await owner.check()).toBe(true);
    await keeper.send(main0, async () => { sent++; return '0x1'; }); // before the move: sent
    await mutateOwnerConfig(dir, (c) => ({ cfg: { ...c!, escrow: '0x00000000000000000000000000000000000000e9' }, out: undefined })); // `owner setup`
    expect(await owner.check()).toBe(false);
    expect(said).toEqual(['owner setup moved the escrow; restart the daemon']);
    await expect(keeper.send(main0, async () => { sent++; return '0x2'; })).rejects.toBeInstanceOf(SpendingStoppedError);
    expect(sent).toBe(1);
    const main = { account: { address: '0x00000000000000000000000000000000000000f0' }, sendTransaction: async () => { sent++; return '0x3'; }, writeContract: async () => { sent++; return '0x4'; } };
    const pool = new DealWalletPool({
      ownerKey: `0x${'11'.repeat(32)}`, publicClient: {} as never, main: main as never, rpcUrl: '', token: token, escrow: base().escrow,
      state: { next: 0, wallets: [] }, save: async () => undefined, canSpend,
    });
    await pool.tick();
    expect(sent).toBe(1);
    expect(pool.state.wallets).toHaveLength(0); // not even planned
  });
});

describe('ownerOnOff', () => {
  it('refuses a mistyped on/off flag instead of silently keeping the saved setting', () => {
    for (const v of ['onn', 'offf', 'yes', 'ON', '']) expect(() => ownerOnOff('--unlinkable', v)).toThrow(/--unlinkable is on or off/);
  });
  it('absent keeps the saved setting; on and off are themselves', () => {
    expect(ownerOnOff('--rebalance', undefined)).toBeUndefined();
    expect(ownerOnOff('--rebalance', 'on')).toBe(true);
    expect(ownerOnOff('--rebalance', 'off')).toBe(false);
  });
});
