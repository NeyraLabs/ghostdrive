/**
 * Moving a vault to new recovery words, for when someone may have seen the old ones.
 *
 * The 24 words are the vault root: every key (documents, the file index, the Ghost ID, the mailbox) is derived from
 * them. So a move makes a new root, re-seals everything under it, and gives the person a new Ghost ID. The old Ghost
 * ID signs a succession statement naming the new one (and the new one signs it too), so contacts, groups and the
 * person's own receipts can follow from the old identity to the new.
 *
 *   1. `move:v1` in the NEW vault says "copying" (written first)
 *   2. file records and documents are copied and re-sealed (rekeyVault: idempotent, nothing is deleted)
 *   3. the succession statement is signed and kept in the new vault's history
 *   4. `move:v1` in the new vault says "done"
 *   5. `move:v1` in the OLD vault says "moved to <new Ghost ID>" (the commit point: devices and nodes still on the
 *      old words see it, stop, and ask to be restored with the new words)
 *
 * An interruption before step 5 leaves the old vault exactly as it was; running the move again finishes it. A vault
 * whose marker still says "copying" is incomplete, and a client says so instead of opening it as if it were whole.
 *
 * Limit, stated plainly: whoever saw the old words can still open everything sealed under them before the move,
 * including copies on other devices and nodes. A move protects what is written after it, and nothing more.
 */

import { base32Decode, base32Encode } from './cid.js';
import type { KeyRing } from './crypto.js';
import type { DocStore } from './docstore.js';
import { verifySignature, publicKeyOf, type Identity } from './identity.js';
import { rekeyVault, type RekeyReport } from './rekey.js';
import type { VaultKV } from './vault.js';

export const MOVE_DOC = 'move:v1';

/** The old Ghost ID hands over to the new one. Both sign the same canonical bytes. */
export interface Succession {
  readonly v: 1;
  readonly from: string;
  readonly to: string;
  readonly at: number;
  /** base32 Ed25519 signature by `from`. */
  readonly fromSig: string;
  /** base32 Ed25519 signature by `to`. */
  readonly toSig: string;
}

/** What `move:v1` holds. In a new vault: `state` and `history`. In a moved-away vault: `movedTo`. */
export interface MoveDoc {
  state?: 'copying' | 'done';
  /** Key id of the vault this one was moved from. */
  fromKeyId?: string;
  started?: number;
  finished?: number;
  /** Every succession that led to this vault, oldest first. */
  history?: Succession[];
  /** Set in the OLD vault once a move finished: where it went. */
  movedTo?: { ghostId: string; keyId: string; at: number; succession: Succession };
}

const te = new TextEncoder();

function canonical(s: Pick<Succession, 'from' | 'to' | 'at'>): Uint8Array {
  return te.encode(JSON.stringify({ v: 1, kind: 'ghostdrive/succession', from: s.from, to: s.to, at: s.at }));
}

export async function signSuccession(from: Identity, to: Identity, at: number): Promise<Succession> {
  if (from.ghostId === to.ghostId) throw new Error('a succession needs two different identities');
  // The canonical bytes are JSON, which spells NaN and both infinities as null: a succession signed at one
  // would verify at the others, so its time would not be bound by either signature.
  if (!Number.isSafeInteger(at) || at < 0) throw new Error('a succession time must be a whole number of milliseconds since the epoch');
  const msg = canonical({ from: from.ghostId, to: to.ghostId, at });
  const [a, b] = await Promise.all([from.sign(msg), to.sign(msg)]);
  return { v: 1, from: from.ghostId, to: to.ghostId, at, fromSig: base32Encode(a), toSig: base32Encode(b) };
}

/** True when both identities signed this succession as it stands. */
export async function verifySuccession(s: Succession): Promise<boolean> {
  try {
    if (s.v !== 1 || s.from === s.to || !Number.isSafeInteger(s.at) || s.at < 0) return false;
    const msg = canonical(s);
    const [a, b] = await Promise.all([
      verifySignature(publicKeyOf(s.from), msg, base32Decode(s.fromSig)),
      verifySignature(publicKeyOf(s.to), msg, base32Decode(s.toSig)),
    ]);
    return a && b;
  } catch {
    return false;
  }
}

/**
 * The Ghost IDs that were this person before, newest first, from a verified chain ending at `current`. A link that
 * does not verify, or does not connect, ends the chain there.
 */
export async function previousGhostIds(history: readonly Succession[] | undefined, current: string): Promise<string[]> {
  const out: string[] = [];
  let at = current;
  for (const s of [...(history ?? [])].reverse()) {
    if (s.to !== at || !(await verifySuccession(s))) break;
    out.push(s.from);
    at = s.from;
  }
  return out;
}

export class MoveError extends Error {
  override readonly name = 'MoveError';
  constructor(message: string, readonly failed: readonly { readonly docId: string; readonly error: string }[] = []) { super(message); }
}

export interface MoveOptions {
  readonly from: KeyRing;
  readonly to: KeyRing;
  readonly kv: VaultKV;
  readonly docs: { readonly from: DocStore; readonly to: DocStore; readonly ids: readonly string[] };
  readonly now?: () => number;
  readonly onProgress?: (done: number, total: number) => void;
}

export interface MoveReport extends RekeyReport {
  readonly succession: Succession;
}

/** Runs (or finishes) a move. Safe to call again after any interruption. */
export async function moveVault(opts: MoveOptions): Promise<MoveReport> {
  const now = opts.now ?? Date.now;
  const ids = opts.docs.ids.filter((id) => id !== MOVE_DOC);
  const [fromId, toId] = await Promise.all([opts.from.identity(), opts.to.identity()]);
  const previous = await opts.docs.from.get<MoveDoc>(MOVE_DOC);
  if (previous.movedTo) throw new MoveError(`this vault was already moved (to ${previous.movedTo.ghostId.slice(0, 8)})`);

  const target = await opts.docs.to.get<MoveDoc>(MOVE_DOC);
  if (target.state === undefined) {
    // a fresh history: what led to the old vault, plus this move once it is signed
    await opts.docs.to.change<MoveDoc>(MOVE_DOC, (d) => {
      d.state = 'copying'; d.fromKeyId = opts.from.keyId; d.started = now();
      d.history = JSON.parse(JSON.stringify(previous.history ?? [])) as Succession[];
    });
  } else if (target.fromKeyId !== opts.from.keyId) {
    throw new MoveError('the new words already hold another vault');
  }

  const report = await rekeyVault({ from: opts.from, to: opts.to, kv: opts.kv, docs: { ...opts.docs, ids }, ...(opts.onProgress ? { onProgress: opts.onProgress } : {}) });
  if (report.failed.length) throw new MoveError(`${report.failed.length} document(s) could not be read on this device; nothing was switched over`, report.failed);

  const done = await opts.docs.to.get<MoveDoc>(MOVE_DOC);
  const last = done.history?.at(-1);
  const succession = last && last.from === fromId.ghostId && last.to === toId.ghostId ? last : await signSuccession(fromId, toId, now());
  await opts.docs.to.change<MoveDoc>(MOVE_DOC, (d) => {
    d.history ??= [];
    if (!d.history.some((s) => s.from === succession.from && s.to === succession.to)) d.history.push(JSON.parse(JSON.stringify(succession)) as Succession);
    d.state = 'done'; d.finished ??= now();
  });
  // the commit point: from here on the old words lead to "moved", not to a live vault
  await opts.docs.from.change<MoveDoc>(MOVE_DOC, (d) => {
    d.movedTo = { ghostId: toId.ghostId, keyId: opts.to.keyId, at: now(), succession: JSON.parse(JSON.stringify(succession)) as Succession };
  });
  return { ...report, succession };
}

/** How a vault stands with respect to moves, for a client and the node to act on. */
export type MoveStatus =
  | { readonly kind: 'normal' }
  | { readonly kind: 'incomplete'; readonly fromKeyId: string }
  | { readonly kind: 'moved'; readonly ghostId: string; readonly at: number };

export function moveStatus(d: Partial<MoveDoc>): MoveStatus {
  if (d.movedTo) return { kind: 'moved', ghostId: d.movedTo.ghostId, at: d.movedTo.at };
  if (d.state === 'copying') return { kind: 'incomplete', fromKeyId: d.fromKeyId ?? '' };
  return { kind: 'normal' };
}
