import { describe, expect, it } from 'vitest';
import { Identity } from '../identity.js';
import { RewardLedger } from '../ledger.js';
import { signStorageReceipt, storageCommitment, type StorageServiceBody } from '../storageService.js';

const ESCROW = '0x0f933da19e62a20998995154c40a942e3eeb067d';
const P1 = '0x32e76cf56a0b42876aad04d5121740806f820220';
const body = (over: Partial<StorageServiceBody> = {}): StorageServiceBody => ({
  chain_id: 84532, escrow: ESCROW, deal_id: '4', epoch: 0, provider: P1, bytes: 1_048_576, epoch_seconds: 300,
  tx_hash: `0x${'ab'.repeat(32)}`, block_number: 54_862_500, ...over,
});

describe('RewardLedger.ingestStorage', () => {
  it('counts nothing when a later receipt in the batch is refused', async () => {
    const op = await Identity.fromSeed(new Uint8Array(32).fill(1));
    const ledger = new RewardLedger({ operators: [op.ghostId], escrows: [`84532:${ESCROW}`] });
    const good = await signStorageReceipt(op, body());
    const badEscrow = await signStorageReceipt(op, body({ deal_id: '5', escrow: `0x${'11'.repeat(20)}` }));

    await expect(ledger.ingestStorage([good, badEscrow])).rejects.toThrow(/escrow list/);
    // The throw must mean nothing was ingested: the first receipt is not left eligible behind it.
    expect(ledger.eligible()).toEqual([]);

    // And it can still be ingested cleanly afterwards, exactly once.
    expect(await ledger.ingestStorage([good])).toBe(1);
    expect(ledger.eligible()).toEqual([await storageCommitment(body())]);
    expect(await ledger.ingestStorage([good])).toBe(0);
  });
});
