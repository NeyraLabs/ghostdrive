import { describe, expect, it } from 'vitest';
import { ETH_TOPUP_WEI, isDenomination } from '@ghostdrive/protocol';
import { DealWalletPool, dealWalletAccount, type DealWalletState } from '../dealWallets.js';

const KEY = `0x${'11'.repeat(32)}` as const;
const TOKEN = '0x00000000000000000000000000000000000000aa' as const;
const ESCROW = '0x00000000000000000000000000000000000000bb' as const;

/** A chain in memory: token balances, ETH balances, and every transaction the main wallet sent. */
function fakeChain(decimals = 6) {
  const tokens = new Map<string, bigint>();
  const eth = new Map<string, bigint>();
  const sent: { kind: 'eth' | 'token'; to: string; amount: bigint }[] = [];
  const publicClient = {
    readContract: async ({ functionName, args }: { functionName: string; args?: unknown[] }) => {
      if (functionName === 'decimals') return decimals;
      if (functionName === 'balanceOf') return tokens.get(String(args![0]).toLowerCase()) ?? 0n;
      if (functionName === 'owed') return 0n;
      throw new Error(functionName);
    },
    getBalance: async ({ address }: { address: string }) => eth.get(address.toLowerCase()) ?? 0n,
    waitForTransactionReceipt: async () => ({ status: 'success' }),
  };
  const main = {
    chain: undefined,
    account: { address: '0x00000000000000000000000000000000000000cc' },
    sendTransaction: async ({ to, value }: { to: string; value: bigint }) => {
      eth.set(to.toLowerCase(), (eth.get(to.toLowerCase()) ?? 0n) + value);
      sent.push({ kind: 'eth', to, amount: value });
      return '0x01' as const;
    },
    writeContract: async ({ functionName, args }: { functionName: string; args: [string, bigint] }) => {
      if (functionName !== 'transfer') throw new Error(`main wallet called ${functionName}`);
      const [to, amount] = args;
      tokens.set(to.toLowerCase(), (tokens.get(to.toLowerCase()) ?? 0n) + amount);
      sent.push({ kind: 'token', to, amount });
      return '0x02' as const;
    },
  };
  return { publicClient, main, tokens, eth, sent };
}

function pool(chain: ReturnType<typeof fakeChain>, state: DealWalletState, extra: Partial<ConstructorParameters<typeof DealWalletPool>[0]> = {}) {
  let t = 1_000_000;
  const p = new DealWalletPool({
    ownerKey: KEY, publicClient: chain.publicClient as never, main: chain.main as never, rpcUrl: 'http://127.0.0.1:1',
    token: TOKEN, escrow: ESCROW, state, save: async () => undefined, poolSize: 3,
    fundingDelay: { minMs: 1000, maxMs: 1000 }, firstDealDelay: { minMs: 0, maxMs: 0 }, now: () => t, rand: () => 0.5, ...extra,
  });
  return { p, advance: (ms: number) => { t += ms; } };
}

describe('deal wallets', () => {
  it('derive the same wallet for the same index and key, and a different one for every index or key', () => {
    const a0 = dealWalletAccount(KEY, 0).address;
    expect(dealWalletAccount(KEY, 0).address).toBe(a0);
    const many = new Set([0, 1, 2, 3, 4, 5].map((i) => dealWalletAccount(KEY, i).address));
    expect(many.size).toBe(6);
    expect(dealWalletAccount(`0x${'22'.repeat(32)}`, 0).address).not.toBe(a0);
  });

  it('are funded only after their delay, and only in fixed denominations', async () => {
    const chain = fakeChain(6);
    const state: DealWalletState = { next: 0, wallets: [] };
    const { p, advance } = pool(chain, state);
    await p.tick();
    expect(state.wallets).toHaveLength(3);
    expect(chain.sent).toHaveLength(0); // scheduled, not yet sent
    advance(1000);
    await p.tick();
    expect(state.wallets.every((w) => w.fundAt === null)).toBe(true);
    for (const s of chain.sent) {
      if (s.kind === 'eth') expect(s.amount).toBe(ETH_TOPUP_WEI);
      else expect(isDenomination(s.amount, 6)).toBe(true);
    }
    expect(chain.sent.filter((s) => s.kind === 'token')).toHaveLength(3);
  });

  it('never pay two deals of one file, and are free again once a deal has ended', async () => {
    const chain = fakeChain(6);
    const state: DealWalletState = { next: 0, wallets: [] };
    const { p, advance } = pool(chain, state);
    await p.tick(); advance(1000); await p.tick();
    const need = 5n * 10n ** 6n;
    const a = await p.take('file-1', need);
    const b = await p.take('file-1', need);
    const c = await p.take('file-1', need);
    expect(new Set([a!.index, b!.index, c!.index]).size).toBe(3);
    for (const w of [a!, b!, c!]) await p.commit(w.index); // their deals were created on chain
    expect(await p.take('file-1', need)).toBeNull(); // every wallet has paid for file-1 or is busy
    await p.release(a!.index);
    expect(await p.take('file-1', need)).toBeNull(); // free again, but it already paid for file-1
    const other = await p.take('file-2', need);
    expect(other!.index).toBe(a!.index); // another file may use it
    // the deal wallet's client signs as the derived address, not the main wallet
    expect(other!.client.account.address).toBe(dealWalletAccount(KEY, a!.index).address);
  });

  it('wait for a top-up when a wallet holds too little, rather than paying from the main wallet', async () => {
    const chain = fakeChain(6);
    const state: DealWalletState = { next: 0, wallets: [] };
    const { p, advance } = pool(chain, state, { poolSize: 1, topUp: 1n });
    await p.tick(); advance(1000); await p.tick();
    const sentBefore = chain.sent.length;
    expect(await p.take('big', 50n * 10n ** 6n)).toBeNull();
    expect(chain.sent.length).toBe(sentBefore); // nothing sent on demand
    expect(state.wallets[0]!.fundAt).not.toBeNull(); // another fixed top-up is scheduled
  });

  it('do not use a wallet up for a file when no deal of it ever reached the chain', async () => {
    const chain = fakeChain(6);
    const state: DealWalletState = { next: 0, wallets: [] };
    const { p, advance } = pool(chain, state, { poolSize: 1 });
    await p.tick(); advance(1000); await p.tick();
    const need = 1n * 10n ** 6n;
    // seen in a test run: placement failed before createDeal (no provider), the wallet was released, and kept the file for ever
    for (let i = 0; i < 5; i++) {
      const w = await p.take('file-1', need);
      expect(w).not.toBeNull();
      await p.release(w!.index);
    }
    expect(state.wallets).toHaveLength(1);
    expect(state.wallets[0]!.sets).toEqual([]);
    expect(state.wallets[0]!.pending).toBeUndefined();
  });

  it('grow the pool when every free wallet has already paid a deal of the file', async () => {
    const chain = fakeChain(6);
    const state: DealWalletState = { next: 0, wallets: [] };
    const { p, advance } = pool(chain, state, { poolSize: 1 });
    await p.tick(); advance(1000); await p.tick();
    const need = 1n * 10n ** 6n;
    const a = await p.take('file-1', need);
    await p.commit(a!.index);
    await p.release(a!.index);
    expect(await p.take('file-1', need)).toBeNull();
    expect(state.wallets).toHaveLength(2); // a new one, funded within the window
    expect(await p.take('file-1', need)).toBeNull(); // not a third one while the second is on its way
    expect(state.wallets).toHaveLength(2);
    advance(1000); await p.tick();
    const b = await p.take('file-1', need);
    expect(b!.index).toBe(1);
  });

  it('schedule a top-up for a wallet with tokens but no gas, instead of skipping it for ever', async () => {
    const chain = fakeChain(6);
    const state: DealWalletState = { next: 0, wallets: [] };
    const { p, advance } = pool(chain, state, { poolSize: 1 });
    await p.tick(); advance(1000); await p.tick();
    chain.eth.set(state.wallets[0]!.address.toLowerCase(), 0n);
    expect(await p.take('file-1', 1n)).toBeNull();
    expect(state.wallets[0]!.fundAt).not.toBeNull();
  });

  it('bring a top-up scheduled under a longer window inside the window now in force', async () => {
    const chain = fakeChain(6);
    const state: DealWalletState = { next: 1, wallets: [{ index: 0, address: dealWalletAccount(KEY, 0).address, fundAt: 1_000_000 + 48 * 3_600_000, funded: '0', sets: [], busy: false }] };
    const { p } = pool(chain, state, { poolSize: 1 });
    await p.tick();
    expect(state.wallets[0]!.fundAt).toBe(1_000_000 + 1000);
  });

  it('free wallets an older build marked for a file they never paid', async () => {
    const chain = fakeChain(6);
    const state: DealWalletState = { next: 0, wallets: [] };
    const { p, advance } = pool(chain, state, { poolSize: 2 });
    await p.tick(); advance(1000); await p.tick();
    const [w0, w1] = state.wallets;
    delete state.v; // as an older build wrote it
    w0!.sets = ['file-1']; w1!.sets = ['file-1'];
    chain.tokens.set(w1!.address.toLowerCase(), BigInt(w1!.funded) - 1n); // w1 paid a deal
    expect(await p.forgetUnpaid()).toBe(1);
    expect(w0!.sets).toEqual([]);
    expect(w1!.sets).toEqual(['file-1']);
    expect(state.v).toBe(2);
    expect(await p.forgetUnpaid()).toBe(0); // once only
  });

  it('keep a mark once the deal reached the chain: a reverted createDeal, a refused offer, a refund, a restart', async () => {
    const chain = fakeChain(6);
    const state: DealWalletState = { next: 0, wallets: [] };
    const { p, advance } = pool(chain, state, { poolSize: 1 });
    await p.tick(); advance(1000); await p.tick();
    const w = await p.take('file-1', 1n);
    await p.commit(w!.index); // createDeal sent, then it reverted or the offer was refused and the deal cancelled
    await p.release(w!.index);
    expect(state.wallets[0]!.sets).toEqual(['file-1']);
    // the refund came back and was withdrawn: balance equals what it was sent, yet it did pay a deal of file-1
    const again = pool(chain, state, { poolSize: 1 }).p;
    await again.recover();
    expect(await again.forgetUnpaid()).toBe(0);
    expect(state.wallets[0]!.sets).toEqual(['file-1']);
  });

  it('a crash after take but before createDeal leaves the wallet free on restart; a committed one stays busy', async () => {
    const chain = fakeChain(6);
    const state: DealWalletState = { next: 0, wallets: [] };
    const { p, advance } = pool(chain, state, { poolSize: 2 });
    await p.tick(); advance(1000); await p.tick();
    const a = await p.take('file-1', 1n);
    const b = await p.take('file-2', 1n);
    await p.commit(b!.index);
    expect(await pool(chain, state, { poolSize: 2 }).p.recover()).toBe(1);
    expect(state.wallets.find((x) => x.index === a!.index)!.busy).toBe(false);
    expect(state.wallets.find((x) => x.index === b!.index)!.busy).toBe(true);
  });

  it('only the end of its own deal frees a wallet', async () => {
    const chain = fakeChain(6);
    const state: DealWalletState = { next: 0, wallets: [] };
    const { p, advance } = pool(chain, state, { poolSize: 1 });
    await p.tick(); advance(1000); await p.tick();
    const w = await p.take('file-1', 1n);
    await p.commit(w!.index);
    await p.bind(w!.index, 7n);
    await p.release(w!.index, 3n); // an older deal of another shard ended
    expect(state.wallets[0]!.busy).toBe(true);
    await p.release(w!.index, 7n);
    expect(state.wallets[0]!.busy).toBe(false);
  });

  it('skip a wallet low on gas or whose refund cannot be read, and use the next one', async () => {
    const chain = fakeChain(6);
    const state: DealWalletState = { next: 0, wallets: [] };
    const { p, advance } = pool(chain, state, { poolSize: 3 });
    await p.tick(); advance(1000); await p.tick();
    const [w0, w1, w2] = state.wallets;
    chain.eth.set(w0!.address.toLowerCase(), ETH_TOPUP_WEI / 10n); // below a third of a top-up
    const read = chain.publicClient.readContract;
    chain.publicClient.readContract = async (q: { functionName: string; args?: unknown[] }) => {
      if (q.functionName === 'owed' && String(q.args?.[1]).toLowerCase() === w1!.address.toLowerCase()) throw new Error('rpc timeout');
      return read(q as never);
    };
    const got = await p.take('file-1', 1n);
    expect(got!.index).toBe(w2!.index);
    expect(w0!.fundAt).not.toBeNull(); // its gas top-up is scheduled
  });

  it('resume a top-up that fails part-way instead of sending its ETH leg again', async () => {
    const chain = fakeChain(6);
    const state: DealWalletState = { next: 0, wallets: [] };
    const { p, advance } = pool(chain, state, { poolSize: 1 });
    await p.tick(); advance(1000);
    const write = chain.main.writeContract;
    let fail = true;
    chain.main.writeContract = async (q: { functionName: string; args: [string, bigint] }) => {
      if (fail) { fail = false; throw new Error('transfer failed'); }
      return write(q);
    };
    await expect(p.tick()).rejects.toThrow('transfer failed'); // the ETH leg landed, the token leg did not
    expect(chain.sent.filter((x) => x.kind === 'eth')).toHaveLength(1);
    expect(state.wallets[0]!.fundAt).not.toBeNull();
    await p.tick();
    expect(chain.sent.filter((x) => x.kind === 'eth')).toHaveLength(1); // resumed, not resent
    expect(chain.sent.filter((x) => x.kind === 'token')).toHaveLength(1);
    expect(state.wallets[0]!.fundAt).toBeNull();
    expect(state.wallets[0]!.funded).toBe(String(10n * 10n ** 6n));
  });

  it('wait a random age after funding before a wallet pays its first deal', async () => {
    const chain = fakeChain(6);
    const state: DealWalletState = { next: 0, wallets: [] };
    const { p, advance } = pool(chain, state, { poolSize: 1, firstDealDelay: { minMs: 600_000, maxMs: 600_000 } });
    await p.tick(); advance(1000); await p.tick();
    expect(await p.take('file-1', 1n)).toBeNull();
    advance(600_000);
    expect(await p.take('file-1', 1n)).not.toBeNull();
  });
});
