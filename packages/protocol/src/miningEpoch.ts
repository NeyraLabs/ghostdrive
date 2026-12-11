/**
 * One mining epoch for one MiningVault (docs/MINING.md): today's budget from the vault's table (utility: 369-year
 * halving; knowledge: the first year after it opens) plus released carry, split by the shadow ledger over verified contributions, paid to each contribution's payout address as a
 * new cumulative claims root, ready for the evaluators to sign.
 *
 *   budget   = dailyBudget(table, day, carry)                        (emission.ts: today + carry/369, or for the
 *                                                                    first-year table what is left / days left)
 *   batch    = ledger.computeBatch(budget, cap, payout account)       (ledger.ts; per-account cap from `capFromDay`)
 *   carry'   = carry − released + (budget − allocated)                unspent work stays in the vault
 *   totals'  = totals + allocations by payout address                 (miningClaims.ts)
 *   message  = EIP-712 Root{epoch, root, total, proofHash, prevEpoch, prevRoot, validUntil}        = MiningVault.digest
 *
 * The state is plain JSON, so the operator can keep it in a file or a database between days. Epoch n covers day
 * n − 1. Nothing here signs or sends: evaluators sign `message` with their own keys (eth_signTypedData_v4, or a raw
 * ECDSA signature over the digest, never EIP-191), anyone submits `propose` with the same `validUntil`.
 */
import { keccak_256 } from '@noble/hashes/sha3.js';
import { dailyBudget } from './emission.js';
import { largestAccountShare, type RewardBatch, type RewardLedger, type UtilityPool } from './ledger.js';
import { accumulate, buildClaimsTree, normalizeAddress, type ClaimsTree, type Hex32 } from './miningClaims.js';
import { deriveNote, parseStealthPayout, randomSecret, type PublishedNote } from './miningNotes.js';

export type VaultKind = 'knowledge' | 'utility';

/** 3.69% of a day's budget per account, once the network has had a month to grow. */
export const DEFAULT_CAP_BPS = 369;
export const DEFAULT_CAP_FROM_DAY = 30;
const ZERO32: Hex32 = `0x${'0'.repeat(64)}`;

export interface VaultState {
  readonly vault: VaultKind;
  /** The next day to settle (0-based from the vault's start). */
  readonly day: number;
  /** Budget unlocked earlier and not yet allocated, in wei (decimal string). */
  readonly carry: string;
  /** Cumulative entitlement per payout address, in wei (decimal strings). */
  readonly totals: Readonly<Record<string, string>>;
  /** Sum of every note issued so far, in wei (decimal string); part of what each root declares. */
  readonly notesTotal?: string;
  /**
   * Contributions already allocated in a proposed epoch. They are never paid again, even while that epoch is still in
   * its challenge window. If a root is vetoed, restore the state saved before that epoch and run it again.
   */
  readonly paid: readonly string[];
  /** Root and total of the last proposed epoch, for the record. */
  readonly lastRoot?: Hex32;
  readonly lastTotal?: string;
  /**
   * Wei an address owes after a correction (decimal strings): withheld from its next allocations and returned to the
   * budget. A corrected root never lowers a cumulative total, because the vault counts what was already claimed
   * against the root's total: lowering one account below its claim would lock everyone else out.
   */
  readonly debts?: Readonly<Record<string, string>>;
}

export const initialVaultState = (vault: VaultKind): VaultState => ({ vault, day: 0, carry: '0', totals: {}, paid: [] });

export interface EpochInput {
  readonly table: readonly bigint[];
  readonly state: VaultState;
  readonly ledger: RewardLedger;
  /**
   * Where a contribution's reward goes: an address (cumulative claims, public) or `stealth:0x<claim key>` for one-time
   * notes (miningNotes.ts). Kept off-chain; the root shows addresses and amounts only.
   */
  readonly payoutOf: (commitment: string) => string | undefined;
  /**
   * Pools for the utility vault (storage / compute / retrieval, bps summing to 10,000): each pool's share goes
   * only to its own entries, an empty pool's share stays as carry. Storage receipts pay the provider their receipt names.
   */
  readonly pools?: Readonly<Record<UtilityPool, number>>;
  /** Ephemeral secret per stealth account for this epoch; random unless a test pins it. */
  readonly ephemeralSecretFor?: (account: string) => Uint8Array;
  readonly now: number;
  readonly challengeMs: number;
  readonly capBps?: number;
  readonly capFromDay?: number;
  /** SHA-256 of the reward-batch proof (RewardBatchProgram), or zero when not proven. */
  readonly proofHash?: Hex32;
  /**
   * The on-chain epoch number this root will be proposed as: the vault's `lastEpoch() + 1`. The vault accepts only
   * consecutive epochs and one pending root at a time, so with a multi-day challenge window a root covers several
   * days and epochs run behind days. Defaults to `state.day + 1` (one root per day).
   */
  readonly epoch?: number;
  /**
   * Over-payments found in a dispute, per payout address, in wei: added to `state.debts` and recovered from that
   * address's future allocations (never by lowering its cumulative total).
   */
  readonly corrections?: Readonly<Record<string, string>>;
}

export interface EpochResult {
  readonly epoch: number;
  /** This epoch's notes with their ephemeral keys, published beside the root so contributors can scan. */
  readonly notes: readonly PublishedNote[];
  readonly batch: RewardBatch;
  readonly tree: ClaimsTree;
  readonly proofHash: Hex32;
  readonly next: VaultState;
  /** Budget offered, allocated and carried, in wei. */
  readonly budget: bigint;
  readonly allocated: bigint;
  readonly carry: bigint;
  /**
   * The EIP-712 digest each evaluator signs for this vault on this chain. `prev` is the vault's current (final)
   * root — epoch 0 and bytes32(0) before the first one — and `validUntil` the signature's expiry in unix seconds.
   */
  digest(chainId: bigint, vaultAddress: string, prev: PrevRoot, validUntil: bigint): Hex32;
}

/** The vault's current final root, which every new root must extend. */
export interface PrevRoot {
  readonly epoch: bigint;
  readonly root: Hex32;
}

export class MiningEpochError extends Error {
  override readonly name = 'MiningEpochError';
}

/** Throws when any address's cumulative total would go down from `prev` to `next`. */
export function assertNoDecrease(prev: ReadonlyMap<string, bigint>, next: ReadonlyMap<string, bigint>): void {
  for (const [a, v] of prev) {
    const now = next.get(normalizeAddress(a)) ?? 0n;
    if (now < v) throw new MiningEpochError(`the cumulative total of ${a} would drop from ${v} to ${now}; record a correction instead`);
  }
}

export async function runMiningEpoch(input: EpochInput): Promise<EpochResult> {
  const { table, state, ledger } = input;
  // Receipts from anyone would let anyone mint contributions: the epoch only runs on a pinned operator list.
  if (!ledger.operators) throw new MiningEpochError('the ledger has no operator list: load the mining operators file');
  const epoch = input.epoch ?? state.day + 1;
  const { budget, carryLeft } = dailyBudget(table, state.day, BigInt(state.carry));
  ledger.markPaid(state.paid);
  const cap = state.day >= (input.capFromDay ?? DEFAULT_CAP_FROM_DAY) ? input.capBps ?? DEFAULT_CAP_BPS : 0;
  const accountOf = (c: string): string => {
    const to = input.payoutOf(c) ?? ledger.payoutOf(c);
    if (!to) throw new MiningEpochError(`no payout address for contribution ${c.slice(0, 12)}`);
    return parseStealthPayout(to) ? to.toLowerCase() : normalizeAddress(to);
  };
  // The cap is per payout account: many contributions paid to one address count as one account.
  const batch = await ledger.computeBatch(epoch, budget, input.now, input.challengeMs, cap, accountOf, input.pools);
  if (cap > 0) {
    const limit = (budget * BigInt(cap)) / 10_000n;
    const top = largestAccountShare(batch.allocations, accountOf);
    if (top > limit) throw new MiningEpochError(`an account would receive ${top} wei, over the ${cap} bps cap of ${limit}`);
  }

  const byAddress = new Map<string, bigint>();
  const byClaimKey = new Map<string, bigint>();
  for (const a of batch.allocations) {
    if (a.amount === 0n) continue;
    const k = accountOf(a.commitment);
    const into = k.startsWith('stealth:') ? byClaimKey : byAddress;
    into.set(k, (into.get(k) ?? 0n) + a.amount);
  }
  // Corrections become debts, paid back out of the address's own next allocations; what is withheld returns to carry.
  const debts = new Map<string, bigint>(Object.entries(state.debts ?? {}).map(([k, v]) => [normalizeAddress(k), BigInt(v)]));
  for (const [k, v] of Object.entries(input.corrections ?? {})) {
    const owed = BigInt(v);
    if (owed < 0n) throw new MiningEpochError('a correction is an amount owed, never negative');
    const a = normalizeAddress(k);
    debts.set(a, (debts.get(a) ?? 0n) + owed);
  }
  let withheld = 0n;
  for (const [a, amount] of byAddress) {
    const owed = debts.get(normalizeAddress(a)) ?? 0n;
    if (owed === 0n) continue;
    const take = owed < amount ? owed : amount;
    byAddress.set(a, amount - take);
    debts.set(normalizeAddress(a), owed - take);
    withheld += take;
  }
  const prior = new Map(Object.entries(state.totals).map(([k, v]) => [k, BigInt(v)]));
  const totals = accumulate(prior, byAddress);
  assertNoDecrease(prior, totals);
  // One note per stealth account per epoch, at a one-time address only that account's holder can spend.
  const notes: PublishedNote[] = [...byClaimKey].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, amount]) => ({
    ...deriveNote(parseStealthPayout(k) as Uint8Array, input.ephemeralSecretFor?.(k) ?? randomSecret()), epoch, amount,
  }));
  const priorNotes = BigInt(state.notesTotal ?? '0');
  const tree = buildClaimsTree(totals, notes, priorNotes);
  const carry = carryLeft + (budget - batch.sumAllocations) + withheld;
  const proofHash = input.proofHash ?? ZERO32;

  return {
    epoch, notes, batch, tree, proofHash, budget, allocated: batch.sumAllocations - withheld, carry,
    next: {
      vault: state.vault, day: state.day + 1, carry: carry.toString(),
      totals: Object.fromEntries([...totals].map(([k, v]) => [k, v.toString()])),
      notesTotal: (priorNotes + notes.reduce((s, n) => s + n.amount, 0n)).toString(),
      // Every contribution in the batch is spent, as in the reward proof's nullifier map, even if its share rounded to 0.
      paid: [...new Set([...state.paid, ...batch.allocations.map((a) => a.commitment)])].sort(),
      lastRoot: tree.root, lastTotal: tree.total.toString(),
      ...([...debts.values()].some((v) => v > 0n) ? { debts: Object.fromEntries([...debts].filter(([, v]) => v > 0n).map(([k, v]) => [k, v.toString()])) } : {}),
    },
    digest: (chainId, vaultAddress, prev, validUntil) =>
      vaultDigest(chainId, vaultAddress, { epoch: BigInt(epoch), root: tree.root, cumulativeTotal: tree.total, proofHash, prevEpoch: prev.epoch, prevRoot: prev.root, validUntil }),
  };
}

const hexBytes = (h: string): Uint8Array => Uint8Array.from((h.slice(2).match(/../g) ?? []).map((x) => parseInt(x, 16)));
/** A bytes32 field as the contract reads it: exactly 32 bytes of hex. The lax parse above read 'zz' as the zero
 * byte and a short field shifted every field after it, so a malformed root could spell another message's digest. */
const bytes32 = (h: Hex32, field: string): Uint8Array => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(h)) throw new RangeError(`${field} must be 32-byte hex`);
  return hexBytes(h);
};
const word = (v: bigint): Uint8Array => hexBytes(`0x${v.toString(16).padStart(64, '0')}`);
const toHex = (b: Uint8Array): Hex32 => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
const keccak = (b: Uint8Array): Uint8Array => keccak_256(b);
const keccakText = (t: string): Uint8Array => keccak(new TextEncoder().encode(t));
const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

/** EIP-712 domain of MiningVault: name "DRIVE MiningVault", version "2". */
export const MINING_VAULT_NAME = 'DRIVE MiningVault';
export const MINING_VAULT_VERSION = '2';
export const MINING_ROOT_TYPEHASH: Hex32 = toHex(keccakText(
  'Root(uint64 epoch,bytes32 root,uint256 cumulativeTotal,bytes32 proofHash,uint64 prevEpoch,bytes32 prevRoot,uint64 validUntil)',
));
const DOMAIN_TYPEHASH = keccakText('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)');

export const MINING_NOTE_CLAIM_TYPEHASH: Hex32 = toHex(keccakText('NoteClaim(uint64 epoch,uint256 amount,address recipient)'));
export const MINING_ANCHORED_ROOT_TYPEHASH: Hex32 = toHex(keccakText(
  'AnchoredRoot(uint64 epoch,bytes32 root,uint256 cumulativeTotal,bytes32 proofHash,bytes32 registryHead,uint64 prevEpoch,bytes32 prevRoot,uint64 validUntil)',
));

export interface RootMessage {
  readonly epoch: bigint;
  readonly root: Hex32;
  readonly cumulativeTotal: bigint;
  readonly proofHash: Hex32;
  readonly prevEpoch: bigint;
  readonly prevRoot: Hex32;
  readonly validUntil: bigint;
}

/** A root bound to the anchored succinct-chain head it was computed from (MiningVault.proposeAnchored). */
export interface AnchoredRootMessage extends RootMessage {
  readonly registryHead: Hex32;
}

const domainSeparator = (chainId: bigint, vaultAddress: string): Uint8Array => keccak(concat([
  DOMAIN_TYPEHASH, keccakText(MINING_VAULT_NAME), keccakText(MINING_VAULT_VERSION), word(chainId), word(BigInt(normalizeAddress(vaultAddress))),
]));
const typedDigest = (chainId: bigint, vaultAddress: string, struct: Uint8Array): Hex32 =>
  toHex(keccak(concat([Uint8Array.of(0x19, 0x01), domainSeparator(chainId, vaultAddress), struct])));

/** MiningVault.digest(...) computed off-chain: keccak256(0x1901 ‖ domainSeparator ‖ hashStruct(Root)). */
export function vaultDigest(chainId: bigint, vaultAddress: string, m: RootMessage): Hex32 {
  return typedDigest(chainId, vaultAddress, keccak(concat([
    hexBytes(MINING_ROOT_TYPEHASH), word(m.epoch), bytes32(m.root, 'root'), word(m.cumulativeTotal), bytes32(m.proofHash, 'proofHash'),
    word(m.prevEpoch), bytes32(m.prevRoot, 'prevRoot'), word(m.validUntil),
  ])));
}

export interface NoteClaimMessage {
  readonly epoch: bigint;
  readonly amount: bigint;
  /** Any address the note's owner names; the vault pays it. */
  readonly recipient: string;
}

/** MiningVault.noteClaimDigest(...) computed off-chain: what a note's secret signs to spend it. */
export function vaultNoteClaimDigest(chainId: bigint, vaultAddress: string, m: NoteClaimMessage): Hex32 {
  return typedDigest(chainId, vaultAddress, keccak(concat([
    hexBytes(MINING_NOTE_CLAIM_TYPEHASH), word(m.epoch), word(m.amount), word(BigInt(normalizeAddress(m.recipient))),
  ])));
}

/** MiningVault.anchoredDigest(...) computed off-chain. */
export function vaultAnchoredDigest(chainId: bigint, vaultAddress: string, m: AnchoredRootMessage): Hex32 {
  return typedDigest(chainId, vaultAddress, keccak(concat([
    hexBytes(MINING_ANCHORED_ROOT_TYPEHASH), word(m.epoch), bytes32(m.root, 'root'), word(m.cumulativeTotal), bytes32(m.proofHash, 'proofHash'),
    bytes32(m.registryHead, 'registryHead'), word(m.prevEpoch), bytes32(m.prevRoot, 'prevRoot'), word(m.validUntil),
  ])));
}
