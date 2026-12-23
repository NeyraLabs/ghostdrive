import { describe, expect, it } from 'vitest';
import { DealIntake } from '../offers.js';

const ESCROW = '0x00000000000000000000000000000000000000e5';
function intake() {
  let chainReads = 0;
  const publicClient = { readContract: async () => { chainReads += 1; throw new Error('should not reach the chain'); } };
  const i = new DealIntake({
    node: {} as never, service: { dealIds: [] } as never, publicClient: publicClient as never,
    walletClient: { account: { address: '0x00000000000000000000000000000000000000aa' } } as never, escrow: ESCROW,
    acceptedTokens: [ESCROW],
  });
  return { i, reads: () => chainReads };
}

describe('DealIntake: cheap refusals before any chain read', () => {
  it('rejects malformed JSON, wrong shapes and offers naming both or neither of shard and cap', async () => {
    const { i, reads } = intake();
    for (const raw of ['not json', '{}', JSON.stringify({ v: 2, escrow: ESCROW, dealId: '1', cap: 'x' }),
      JSON.stringify({ v: 1, escrow: ESCROW, dealId: '1' }),
      JSON.stringify({ v: 1, escrow: ESCROW, dealId: '-1', cap: 'x' }),
      JSON.stringify({ v: 1, escrow: ESCROW, dealId: '1', cap: 'x', shard: { layout: { v: 1, k: 1, m: 0, stripes: [{ data: ['a'], sizes: [1], parity: [] }] }, index: 0 } })]) {
      expect(await i.consider(raw)).toEqual({ accepted: false, reason: 'malformed offer' });
    }
    expect(reads()).toBe(0);
    expect(i.stats).toEqual({ offers: 6, accepted: 0, rejected: 6 });
  });

  it('rejects an offer for another escrow without touching the chain', async () => {
    const { i, reads } = intake();
    const r = await i.consider(JSON.stringify({ v: 1, escrow: '0x00000000000000000000000000000000000000ff', dealId: '1', cap: 'drive3:x' }));
    expect(r.reason).toMatch(/does not serve that escrow/);
    expect(reads()).toBe(0);
  });
});

describe('DealIntake: price is checked before any block is downloaded', () => {
  it('refuses a shard offer too cheap for its on-chain size without calling prepare', async () => {
    const provider = '0x00000000000000000000000000000000000000aa';
    let prepared = 0;
    const deal = [ESCROW, provider, ESCROW, `0x${'11'.repeat(32)}`, 10n, 4n, 10n, 0n, 1n, 0n, 0n, 0n, 0, 0, 8] as const;
    const i = new DealIntake({
      node: {} as never,
      service: { dealIds: [], local: { has: async () => false }, prepare: async () => { prepared += 1; throw new Error('must not fetch'); } } as never,
      publicClient: { readContract: async ({ functionName }: { functionName: string }) => (functionName === 'BLOCK_SECONDS' ? 0n : deal) } as never,
      walletClient: { account: { address: provider } } as never, escrow: ESCROW, minPricePerGiBEpoch: 50n, acceptedTokens: [ESCROW],
    });
    const layout = { v: 1, k: 1, m: 0, stripes: [{ data: ['bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy'], sizes: [10], parity: [] }] };
    const r = await i.consider(JSON.stringify({ v: 1, escrow: ESCROW, dealId: '7', shard: { layout, index: 0 } }));
    expect(r).toEqual({ accepted: false, reason: 'price 1 below 50 per epoch' });
    expect(prepared).toBe(0);
  });

  it('a unique-replica offer names the deal\'s own copy; one that does not match its shard is refused', async () => {
    const provider = '0x00000000000000000000000000000000000000aa';
    const deal = [ESCROW, provider, ESCROW, `0x${'11'.repeat(32)}`, 10n, 4n, 10n, 0n, 1n, 0n, 0n, 0n, 0, 0, 8] as const;
    const i = new DealIntake({
      node: {} as never,
      service: { dealIds: [], local: { has: async () => false }, prepare: async () => { throw new Error('must not fetch'); } } as never,
      publicClient: { readContract: async ({ functionName }: { functionName: string }) => (functionName === 'BLOCK_SECONDS' ? 0n : deal) } as never,
      walletClient: { account: { address: provider } } as never, escrow: ESCROW, minPricePerGiBEpoch: 50n, acceptedTokens: [ESCROW],
    });
    const layout = { v: 1, k: 1, m: 0, stripes: [{ data: ['bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy'], sizes: [10], parity: [] }] };
    const copy = 'bafkreif7nyx7zyn2ccjtc3rr6inv23kqtq3dysczomdqtmiyiq7l4kl3wy';
    // the right length: read as the deal's copy (refused here on price, before any download)
    const ok = await i.consider(JSON.stringify({ v: 1, escrow: ESCROW, dealId: '7', shard: { layout, index: 0, replica: { v: 1, cids: [copy] } } }));
    expect(ok).toEqual({ accepted: false, reason: 'price 1 below 50 per epoch' });
    const bad = await i.consider(JSON.stringify({ v: 1, escrow: ESCROW, dealId: '7', shard: { layout, index: 0, replica: { v: 1, cids: [copy, copy] } } }));
    expect(bad).toEqual({ accepted: false, reason: 'invalid shard layout' });
  });
});

describe('DealIntake: token and size bounds', () => {
  const provider = '0x00000000000000000000000000000000000000aa';
  const TRAP = '0x00000000000000000000000000000000000000bb';
  const make = (deal: readonly unknown[], blockSeconds = 0n) => new DealIntake({
    node: {} as never,
    service: { dealIds: [], local: { has: async () => false }, prepare: async () => { throw new Error('must not fetch'); } } as never,
    publicClient: { readContract: async ({ functionName }: { functionName: string }) => (functionName === 'BLOCK_SECONDS' ? blockSeconds : deal) } as never,
    walletClient: { account: { address: provider } } as never, escrow: ESCROW, acceptedTokens: [ESCROW],
  });
  const offer = JSON.stringify({ v: 1, escrow: ESCROW, dealId: '7', cap: 'drive3:x' });
  const base = (token: string, epochs: bigint, epochBlocks: bigint, challenges: number) =>
    [ESCROW, provider, token, `0x${'11'.repeat(32)}`, 10n, epochs, epochBlocks, 0n, 10n ** 24n, 0n, 0n, 0n, 0, 0, challenges] as const;

  it('refuses a deal in a token the node does not accept, before downloading anything', async () => {
    expect((await make(base(TRAP, 4n, 10n, 8)).consider(offer)).reason).toMatch(/is not accepted here/);
  });
  it('refuses absurd lengths, epoch sizes and challenge counts', async () => {
    expect((await make(base(ESCROW, 1_000_000n, 10n, 8)).consider(offer)).reason).toMatch(/deal length/);
    expect((await make(base(ESCROW, 4n, 1000n, 8)).consider(offer)).reason).toMatch(/epoch length 1000 blocks/);
    expect((await make(base(ESCROW, 4n, 10n, 1)).consider(offer)).reason).toMatch(/challenges/);
  });

  it('with drand on, epochs are seconds: 10 s is too short to fetch a round, 300 s is fine', async () => {
    expect((await make(base(ESCROW, 4n, 10n, 8), 2n).consider(offer)).reason).toMatch(/epoch length 10 seconds/);
    expect((await make(base(ESCROW, 4n, 300n, 8), 2n).consider(offer)).reason).not.toMatch(/epoch length/);
    });
  });

  describe('DealIntake: pending accept', () => {
    it('answers temporarily while a sent accept settles off-queue, and never accepts twice', async () => {
      const provider = '0x00000000000000000000000000000000000000aa';
      const root = '11'.repeat(32);
      let active = false;
      let accepts = 0;
      let acceptedCalls = 0;
      const added: unknown[] = [];
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const deal = () => [ESCROW, provider, ESCROW, '0x' + root, 1n, 4n, 10n, 0n, 10n ** 24n, 0n, 0n, 0n, 0, active ? 1 : 0, 8] as const;
      const intake = new DealIntake({
        node: {} as never,
        service: { dealIds: [], local: { has: async () => false, delete: async () => undefined }, prepare: async () => ({ root, segmentCount: 1, bytes: 100 }), addDeal: (d: unknown) => { added.push(d); } } as never,
        publicClient: {
          readContract: async ({ functionName }: { functionName: string }) => (functionName === 'BLOCK_SECONDS' ? 0n : deal()),
          getTransactionCount: async () => 0,
          waitForTransactionReceipt: async () => { throw new Error('receipt unreadable'); },
          getTransactionReceipt: async () => { await gate; return { status: 'success' }; },
          getTransaction: async () => ({ nonce: 0 }),
        } as never,
        walletClient: { account: { address: provider }, writeContract: async () => { accepts += 1; return '0x' + 'ab'.repeat(32); } } as never,
        escrow: ESCROW, acceptedTokens: [ESCROW], acceptRecheckMs: 5, temporaryRetryMs: 1234,
        onAccepted: async () => { acceptedCalls += 1; },
      });
      const offer = JSON.stringify({ v: 1, escrow: ESCROW, dealId: '7', cap: 'drive3:x' });
      const first = await Promise.race([intake.consider(offer), new Promise<null>((resolve) => setTimeout(() => resolve(null), 500))]);
      expect(first).toMatchObject({ accepted: false, code: 'accept', retryAfterMs: 1234 });
      const repeat = await intake.consider(offer);
      expect(repeat).toMatchObject({ accepted: false, code: 'accept' });
      expect(accepts).toBe(1);
      active = true;
      release();
      for (let i = 0; i < 100 && added.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(added).toHaveLength(1);
      expect(acceptedCalls).toBe(1);
      expect(accepts).toBe(1);
    });
  });
