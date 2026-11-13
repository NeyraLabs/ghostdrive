import { describe, expect, it } from 'vitest';
import { ShardKeeper, SpendingStoppedError } from '../replacement.js';
import { fromJson, toJson, type OwnerConfig } from '../owner.js';

const ESCROW = '0x00000000000000000000000000000000000000e5';
const VAULT = '0x00000000000000000000000000000000000000f7';
const TOKEN = '0x00000000000000000000000000000000000000c0';
const ME = '0x00000000000000000000000000000000000000a1';
const OPEN = 0;
const ACTIVE = 1;

type Send = (wallet: { account: { address: string } }, fn: () => Promise<`0x${string}`>, cleanup?: boolean) => Promise<`0x${string}`>;

/**
 * A keeper whose chain answers every deal read with `status` and every `owed` read with `owed` (until a withdraw that
 * lands); spending is stopped (an escrow move).
 */
function stoppedKeeper(status: number, pending: object[] = [], o: { owed?: bigint; withdrawLands?: boolean; dealWallets?: object } = {}) {
  const deal = (s: number) => [ME, '0x00000000000000000000000000000000000000bb', ESCROW, `0x${'11'.repeat(32)}`, 10n, 4n, 300n, 0n, 1n, 0n, 0n, 0n, 0, s, 8] as const;
  const sent: string[] = [];
  const walletClient = {
    account: { address: ME }, chain: undefined,
    writeContract: async ({ functionName }: { functionName: string }) => {
      sent.push(functionName);
      if (functionName === 'withdraw' && o.withdrawLands !== false) owed = 0n;
      return '0x01' as const;
    },
  };
  let owed = o.owed ?? 0n;
  const set = { id: 's', name: 'n', layout: { k: 1, m: 0 }, terms: { token: TOKEN }, deals: [] };
  const k = new ShardKeeper({
    sets: o.owed !== undefined ? [set] : [], escrow: ESCROW, walletClient,
    publicClient: {
      readContract: async ({ functionName }: { functionName: string }) => (functionName === 'owed' ? owed : deal(status)),
      waitForTransactionReceipt: async () => ({ status: 'success' }),
    },
    canSpend: () => false,
    memory: { refusedUntil: {}, walletsSpent: {}, pendingCancels: pending },
    ...(o.dealWallets ? { dealWallets: o.dealWallets } : {}),
  } as never);
  return { k, sent, walletClient };
}

describe('after an escrow move, money still comes back', () => {
  it('a spend is refused but a cleanup (cancel, withdraw) goes', async () => {
    const { k, walletClient } = stoppedKeeper(OPEN);
    const send = (k as unknown as { send: Send }).send.bind(k);
    await expect(send(walletClient, async () => '0x01')).rejects.toBeInstanceOf(SpendingStoppedError);
    await expect(send(walletClient, async () => '0x02', true)).resolves.toBe('0x02');
  });

  it("this node's refused deal still Open is cancelled even though spending stopped", async () => {
    const { k, sent } = stoppedKeeper(OPEN, [{ dealId: '7', setId: 's', index: 0, provider: '0xbb' }]);
    const lines = await k.stopReport('https://rpc.example');
    expect(sent).toContain('cancelDeal');
    expect(lines).toEqual([]); // cancelled: nothing left to do by hand
  });

  it('a RepairVault deal that could not be cancelled is listed with the vault cancel command', async () => {
    const { k } = stoppedKeeper(OPEN, [{ dealId: '9', setId: 's', index: 0, provider: '0xbb', vault: true }]); // no payer here
    const lines = await k.stopReport('https://rpc.example', VAULT);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('deal 9');
    expect(lines[0]).toContain(`cast send ${VAULT} "cancel(uint256)" 9 --rpc-url https://rpc.example`);
  });

  it('the old escrow refunds the main wallet: withdrawn on the way out, nothing listed', async () => {
    const { k, sent } = stoppedKeeper(OPEN, [], { owed: 25n });
    expect(await k.stopReport('https://rpc.example')).toEqual([]);
    expect(sent).toEqual(['withdraw']);
  });

  it('a refund still owed after the last pass is listed with the exact withdraw command', async () => {
    const { k } = stoppedKeeper(OPEN, [], { owed: 25n, withdrawLands: false });
    const lines = await k.stopReport('https://rpc.example');
    expect(lines).toEqual([`escrow ${ESCROW} still owes 25 of ${TOKEN} to ${ME}: cast send ${ESCROW} "withdraw(address)" ${TOKEN} --rpc-url https://rpc.example --private-key <the owner key>`]);
  });

  it('every deal wallet reclaims its refunds; one still owed is listed with its own withdraw command', async () => {
    let reclaimed = 0;
    const dealWallets = { reclaimAll: async () => { reclaimed++; return [{ index: 2, address: '0x00000000000000000000000000000000000000d2', token: TOKEN, owed: 7n }]; } };
    const { k } = stoppedKeeper(OPEN, [], { dealWallets });
    const lines = await k.stopReport('https://rpc.example');
    expect(reclaimed).toBe(1);
    expect(lines).toEqual([`escrow ${ESCROW} still owes 7 to deal wallet 2 (0x00000000000000000000000000000000000000d2): cast send ${ESCROW} "withdraw(address)" ${TOKEN} --rpc-url https://rpc.example --private-key <m/369'/1'/2' of the owner key>`]);
  });

  it('a pending cancel that turned Active is not listed as Open', async () => {
    const { k } = stoppedKeeper(ACTIVE, [{ dealId: '7', setId: 'gone', index: 0, provider: '0xbb' }]);
    expect(await k.stopReport('https://rpc.example')).toEqual([]);
  });
});

describe('a shard adopted from a RepairVault repair remembers it', () => {
  it('the vault flag survives owner.json', () => {
    const cfg = {
      rpcUrl: 'x', escrow: ESCROW, registry: ESCROW, token: ESCROW,
      sets: [{
        id: 's', name: 'n', createdAt: 't', layout: { k: 1, m: 2 },
        terms: { epochs: 1n, epochBlocks: 1n, pricePerGiBEpoch: 1n, stake: 0n, challenges: 1, token: ESCROW },
        deals: [{ index: 0, dealId: 5n, provider: null, vault: true }, { index: 1, dealId: 6n, provider: null }],
      }],
    } as unknown as OwnerConfig;
    const back = fromJson(JSON.parse(JSON.stringify(toJson(cfg))));
    expect(back.sets[0]!.deals[0]!.vault).toBe(true);
    expect(back.sets[0]!.deals[1]!.vault).toBeUndefined();
  });
});
