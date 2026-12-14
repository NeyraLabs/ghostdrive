import { describe, expect, it } from 'vitest';
import { Identity } from '../identity.js';
import { LedgerError, RewardLedger, poolBudgets } from '../ledger.js';
import { emissionTable } from '../emission.js';
import { initialVaultState, runMiningEpoch } from '../miningEpoch.js';
import { STORAGE_COUNT, signStorageReceipt, storageCommitment, storageDealProblem, storageWeight, verifyStorageReceipt, type StorageServiceBody } from '../storageService.js';

const ESCROW = '0x0f933da19e62a20998995154c40a942e3eeb067d';
const P1 = '0x32e76cf56a0b42876aad04d5121740806f820220';
const P3 = '0xdc113bff82f04021b615a5d4503dc171f5fdc0b9';
const body = (over: Partial<StorageServiceBody> = {}): StorageServiceBody => ({
  chain_id: 84532, escrow: ESCROW, deal_id: '4', epoch: 0, provider: P1, bytes: 1_048_576, epoch_seconds: 300,
  tx_hash: `0x${'ab'.repeat(32)}`, block_number: 54_862_500, ...over,
});
const TABLE7 = { storage: 6300, compute: 2700, retrieval: 1000 } as const;

describe('storage service receipts', () => {
  it('one proven epoch is one commitment, weighed bytes × seconds, signed by the operator', async () => {
    const op = await Identity.fromSeed(new Uint8Array(32).fill(1));
    const r = await signStorageReceipt(op, body());
    await expect(verifyStorageReceipt(r)).resolves.toBeUndefined();
    expect(storageWeight(r.body)).toBe(1_048_576n * 300n);
    expect(await storageCommitment(body())).toBe(await storageCommitment(body({ provider: P3, tx_hash: `0x${'cd'.repeat(32)}` })));
    expect(await storageCommitment(body())).not.toBe(await storageCommitment(body({ epoch: 1 })));
    await expect(verifyStorageReceipt({ ...r, body: { ...r.body, bytes: 2048 } })).rejects.toThrow(/signature/);
    await expect(signStorageReceipt(op, body({ bytes: 1000 }))).rejects.toThrow(/1 KiB/);
    await expect(signStorageReceipt(op, body({ escrow: ESCROW.toUpperCase() }))).rejects.toThrow(/lower-case/);
  });

  it('the ledger takes receipts only from pinned operators and escrows, and counts an epoch once', async () => {
    const op = await Identity.fromSeed(new Uint8Array(32).fill(1));
    const stranger = await Identity.fromSeed(new Uint8Array(32).fill(2));
    const l = new RewardLedger({ operators: [op.ghostId], escrows: [`84532:${ESCROW}`] });
    expect(await l.ingestStorage([await signStorageReceipt(op, body()), await signStorageReceipt(op, body())])).toBe(1);
    await expect(l.ingestStorage([await signStorageReceipt(stranger, body({ epoch: 2 }))])).rejects.toThrow(LedgerError);
    await expect(l.ingestStorage([await signStorageReceipt(op, body({ escrow: `0x${'11'.repeat(20)}` }))])).rejects.toThrow(/escrow list/);
    const c = await storageCommitment(body());
    expect(l.eligible()).toEqual([c]);
    expect(l.poolOf(c)).toBe('storage');
    expect(l.payoutOf(c)).toBe(P1);
  });
});

// a deal's declared size is not proven by the escrow's challenge (2^42 identical segments
// prove with one), so a self-deal of 4 PiB at price 0 took nearly the whole storage pool. Until a replication proof
// exists, what counts is bounded: an eligible deal (owner is not provider, paid, staked), its size capped, and a
// provider's deals capped per ledger.
describe('one proven epoch cannot be paid twice, and can be disputed', () => {
  it('rejects a non-canonical deal id alias of the same epoch', async () => {
    const op = await Identity.fromSeed(new Uint8Array(32).fill(1));
    const l = new RewardLedger({ operators: [op.ghostId], escrows: [`84532:${ESCROW}`] });
    expect(await l.ingestStorage([await signStorageReceipt(op, body({ deal_id: '7' }))])).toBe(1);
    // "007" is the same deal on chain; it must not mint a second commitment for the epoch.
    await expect(signStorageReceipt(op, body({ deal_id: '007' }))).rejects.toThrow(/canonical/);
    await expect(signStorageReceipt(op, body({ deal_id: '07' }))).rejects.toThrow(/canonical/);
    expect(l.eligible()).toHaveLength(1);
    // deal id zero itself stays valid.
    expect(await l.ingestStorage([await signStorageReceipt(op, body({ deal_id: '0' }))])).toBe(1);
  });

  it('a storage commitment can be disputed and is quarantined from eligibility', async () => {
    const op = await Identity.fromSeed(new Uint8Array(32).fill(1));
    const l = new RewardLedger({ operators: [op.ghostId], escrows: [`84532:${ESCROW}`] });
    await l.ingestStorage([await signStorageReceipt(op, body())]);
    const c = await storageCommitment(body());
    expect(l.eligible()).toEqual([c]);
    const d = l.dispute(c, 'proof does not match the chain', 1_000);
    expect(d.resolved).toBe('open');
    expect(l.eligible()).toEqual([]);
    expect(() => l.dispute('f'.repeat(64), 'nope', 1_000)).toThrow(/unknown contribution/);
  });
});

describe('storage weight cannot be inflated by declaring size', () => {
  const deal = (over: Record<string, unknown> = {}) => ({ owner: P3, provider: P1, pricePerEpoch: 1000n, stake: 10n, segmentCount: 1024n, ...over });
  it('a self-deal, a free deal or an unstaked deal does not count', () => {
    expect(storageDealProblem(deal())).toBeNull();
    expect(storageDealProblem(deal({ owner: P1.toUpperCase().replace('0X', '0x') }))).toMatch(/owner/);
    expect(storageDealProblem(deal({ pricePerEpoch: 0n }))).toMatch(/price/);
    expect(storageDealProblem(deal({ stake: 0n }))).toMatch(/stake/);
  });
  it('a declared 4 PiB weighs no more than the per-deal cap', () => {
    const huge = body({ bytes: 2 ** 42 * 1024 });
    expect(storageWeight(huge)).toBe(BigInt(STORAGE_COUNT.maxDealBytes) * 300n);
  });
  it('the ledger counts at most the cap of deals per provider', async () => {
    const op = await Identity.fromSeed(new Uint8Array(32).fill(1));
    const l = new RewardLedger({ operators: [op.ghostId], escrows: [`84532:${ESCROW}`] });
    const many = await Promise.all(Array.from({ length: STORAGE_COUNT.maxDealsPerProvider + 5 }, (_, i) => signStorageReceipt(op, body({ deal_id: String(100 + i) }))));
    expect(await l.ingestStorage(many)).toBe(STORAGE_COUNT.maxDealsPerProvider);
    // another provider is not affected
    expect(await l.ingestStorage([await signStorageReceipt(op, body({ deal_id: '999', provider: P3 }))])).toBe(1);
  });
});

describe('Proof-of-Utility pools', () => {
  it('split the budget 63 / 27 / 10 with the remainder to the first pool', () => {
    expect(poolBudgets(1000n, TABLE7)).toEqual([['storage', 630n], ['compute', 270n], ['retrieval', 100n]]);
    expect(poolBudgets(7n, TABLE7).reduce((s, [, b]) => s + b, 0n)).toBe(7n);
    expect(() => poolBudgets(1000n, { storage: 5000, compute: 2700, retrieval: 1000 })).toThrow(/10,000/);
  });

  it('a utility epoch pays storage providers from the storage pool only, by bytes × seconds; the rest stays as carry', async () => {
    const op = await Identity.fromSeed(new Uint8Array(32).fill(1));
    const l = new RewardLedger({ operators: [op.ghostId], escrows: [`84532:${ESCROW}`] });
    await l.ingestStorage([
      await signStorageReceipt(op, body({ deal_id: '4', provider: P1 })),
      await signStorageReceipt(op, body({ deal_id: '4', epoch: 1, provider: P1 })),
      await signStorageReceipt(op, body({ deal_id: '5', provider: P3, bytes: 2_097_152 })),
    ]);
    const table = emissionTable();
    const r = await runMiningEpoch({ table, state: initialVaultState('utility'), ledger: l, payoutOf: () => undefined, now: 0, challengeMs: 0, pools: TABLE7 });
    const storagePool = (r.budget * 6300n) / 10_000n + (r.budget - (r.budget * 6300n) / 10_000n - (r.budget * 2700n) / 10_000n - (r.budget * 1000n) / 10_000n);
    expect(r.allocated).toBe(storagePool);
    expect(r.carry).toBe(r.budget - storagePool);
    // P1 kept 1 MiB for two epochs, P3 2 MiB for one: equal byte-seconds, equal pay (±1 wei)
    const a1 = BigInt(r.next.totals[P1] ?? '0'); const a3 = BigInt(r.next.totals[P3] ?? '0');
    expect(a1 + a3).toBe(storagePool);
    expect(a1 > a3 ? a1 - a3 : a3 - a1).toBeLessThanOrEqual(1n);
    expect(r.next.paid).toHaveLength(3);
  });
});
