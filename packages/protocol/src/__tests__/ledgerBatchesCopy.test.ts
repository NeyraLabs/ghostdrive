import { describe, expect, it } from 'vitest';
import { RewardLedger, type RewardBatch } from '../ledger.js';

describe('RewardLedger.batches', () => {
  it('hands out copies, so mutating one cannot forge, drop, or finalize a batch', async () => {
    const ledger = new RewardLedger();
    const handed = await ledger.computeBatch(1, 1000n, 1000, 100);

    // Forge a final batch through every reference handed out: the computeBatch result and the map.
    (handed as { status: string }).status = 'final';
    (handed.allocations as { commitment: string; amount: bigint; weight: bigint }[])
      .push({ commitment: 'fake', amount: 999n, weight: 1n });
    const map = ledger.batches as Map<number, RewardBatch>;
    map.get(1)!.status = 'final';
    map.delete(1);
    map.set(2, { ...handed, epoch: 2 });

    expect(ledger.batches.get(1)?.status).toBe('provisional');
    expect(ledger.batches.get(1)?.allocations).toEqual([]);
    expect(ledger.batches.has(2)).toBe(false);
    await expect(ledger.claim(1, 'fake')).rejects.toThrow(/not final/);

    // Finalizing still works on the ledger's own batch, and its copy is equally inert.
    const finalized = ledger.finalize(1, 1100);
    expect(finalized.status).toBe('final');
    (finalized.allocations as { commitment: string; amount: bigint; weight: bigint }[])
      .push({ commitment: 'fake', amount: 999n, weight: 1n });
    expect(ledger.batches.get(1)?.allocations).toEqual([]);
    await expect(ledger.claim(1, 'fake')).rejects.toThrow(/not in this batch/);
  });
});
