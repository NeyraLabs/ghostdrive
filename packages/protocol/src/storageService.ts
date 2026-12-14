/**
 * Proof-of-Utility for storage. A provider earns DRIVE for
 * an epoch only when StorageEscrow verified its possession proof on chain (`EpochProven`). An operator on the pinned
 * list reads those events from an allow-listed escrow and signs one `storage_service` receipt per proven epoch; the
 * ledger weighs it by what was kept — bytes × seconds — with no quality score, because a storage proof is a measured
 * service, not a judgment. Anyone can check every receipt against the chain: the transaction, the deal, the epoch.
 *
 * The commitment is (chain, escrow, deal, epoch), so a proven epoch is paid at most once, whoever signs it.
 */
import type { Signer } from './identity.js';
import { hashOf, signObject, verifyObject, type Signed } from './signed.js';

export interface StorageServiceBody {
  readonly [k: string]: string | number;
  readonly chain_id: number;
  /** StorageEscrow address, lower-case. */
  readonly escrow: string;
  readonly deal_id: string;
  readonly epoch: number;
  /** The provider's wallet (lower-case): the payout account. */
  readonly provider: string;
  /** segmentCount × 1 KiB: the bytes the deal commits to (ciphertext). */
  readonly bytes: number;
  /** Length of the proven epoch in seconds (drand-on escrows) — the time the bytes were kept. */
  readonly epoch_seconds: number;
  /** The transaction that carried the verified proof. */
  readonly tx_hash: string;
  readonly block_number: number;
}
export type StorageReceipt = Signed<'storage_service', StorageServiceBody>;

export class StorageServiceError extends Error {
  constructor(message: string) { super(message); this.name = 'StorageServiceError'; }
}

const ADDR = /^0x[0-9a-f]{40}$/;
const TX = /^0x[0-9a-f]{64}$/;

export function checkStorageBody(b: StorageServiceBody): void {
  if (!Number.isSafeInteger(b.chain_id) || b.chain_id <= 0) throw new StorageServiceError('bad chain id');
  if (!ADDR.test(b.escrow) || !ADDR.test(b.provider)) throw new StorageServiceError('addresses must be lower-case 20-byte hex');
  // Canonical decimal only: the commitment hashes the raw string, so "007" and "7" would
  // otherwise be two commitments for one proven epoch and the epoch could be paid twice.
  if (!/^(0|[1-9][0-9]*)$/.test(b.deal_id)) throw new StorageServiceError('deal id is a canonical decimal integer');
  if (!Number.isSafeInteger(b.epoch) || b.epoch < 0) throw new StorageServiceError('bad epoch');
  if (!Number.isSafeInteger(b.bytes) || b.bytes <= 0 || b.bytes % 1024 !== 0) throw new StorageServiceError('bytes must be a positive multiple of 1 KiB');
  if (!Number.isSafeInteger(b.epoch_seconds) || b.epoch_seconds < 30) throw new StorageServiceError('epoch seconds must be at least 30');
  if (!TX.test(b.tx_hash)) throw new StorageServiceError('bad transaction hash');
  if (!Number.isSafeInteger(b.block_number) || b.block_number <= 0) throw new StorageServiceError('bad block number');
}

export async function signStorageReceipt(operator: Signer, body: StorageServiceBody): Promise<StorageReceipt> {
  checkStorageBody(body);
  return signObject(operator, 'storage_service', body);
}

/** One proven epoch of one deal: the ledger's commitment for it. */
export const storageCommitment = (b: Pick<StorageServiceBody, 'chain_id' | 'escrow' | 'deal_id' | 'epoch'>): Promise<string> =>
  hashOf({ kind: 'storage_service', chain_id: b.chain_id, escrow: b.escrow, deal_id: b.deal_id, epoch: b.epoch });

/**
 * What may count while the escrow's challenge proves possession of the data but not of its declared size (a tree of
 * 2^k identical segments proves with one): a deal's size counts up to `maxDealBytes`, and a provider's deals up to
 * `maxDealsPerProvider` in one ledger. A self-deal of 4 PiB at price 0 took nearly the whole storage pool before
 * this cap existed. A replication proof (a per-provider encoding committed in the root) lifts this.
 */
export const STORAGE_COUNT = Object.freeze({ maxDealBytes: 64 * 2 ** 30, maxDealsPerProvider: 16 });

/** A deal as the escrow reads it, for the operator's check before it signs a receipt. */
export interface StorageDealTerms {
  readonly owner: string; readonly provider: string; readonly pricePerEpoch: bigint; readonly stake: bigint; readonly segmentCount: bigint;
}

/** Why a deal's proven epochs must not earn storage weight, or null: a provider dealing with itself, a free or unstaked deal. */
export function storageDealProblem(d: StorageDealTerms): string | null {
  if (d.owner.toLowerCase() === d.provider.toLowerCase()) return 'the owner is the provider';
  if (d.pricePerEpoch <= 0n) return 'the deal pays no price';
  if (d.stake <= 0n) return 'the provider put no stake on the deal';
  if (d.segmentCount <= 0n) return 'the deal stores nothing';
  return null;
}

/** bytes × seconds: what the receipt weighs in the storage pool, its bytes capped at STORAGE_COUNT.maxDealBytes. */
export const storageWeight = (b: Pick<StorageServiceBody, 'bytes' | 'epoch_seconds'>): bigint =>
  BigInt(Math.min(b.bytes, STORAGE_COUNT.maxDealBytes)) * BigInt(b.epoch_seconds);

/** Verifies the signature and the body; the chain check (the tx emitted EpochProven) is the caller's. */
export async function verifyStorageReceipt(r: StorageReceipt): Promise<void> {
  if (r.kind !== 'storage_service') throw new StorageServiceError('not a storage_service receipt');
  checkStorageBody(r.body);
  if (!(await verifyObject(r))) throw new StorageServiceError('signature does not verify');
}
