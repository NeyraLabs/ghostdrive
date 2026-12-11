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

describe('RewardLedger.dispute', () => {
  it('quarantines a storage epoch like a contribution', async () => {
    const op = await Identity.fromSeed(new Uint8Array(32).fill(1));
    const ledger = new RewardLedger({ operators: [op.ghostId], escrows: [`84532:${ESCROW}`] });
    expect(await ledger.ingestStorage([await signStorageReceipt(op, body())])).toBe(1);
    const commitment = await storageCommitment(body());
    expect(ledger.eligible()).toEqual([commitment]);

    // Storage epochs are paid from the same batches, so the challenge window must be able to
    // quarantine one; this used to throw "unknown contribution".
    const dispute = ledger.dispute(commitment, 'epoch not proven', 1000);
    expect(ledger.eligible()).toEqual([]);

    ledger.resolve(dispute, 'rejected');
    expect(ledger.eligible()).toEqual([commitment]);
    expect(() => ledger.dispute('no-such-commitment', 'x', 1000)).toThrow(/unknown contribution/);
  });
});
