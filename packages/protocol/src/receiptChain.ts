/**
 * Reading a receipt chain: the evidence levels and processing modes, the shape of a receipt, the rules that make a
 * receipt's claim possible, and the replay that checks a whole log (signatures, sequence, hash links, nonces, claim
 * rules and the order of steps). The ledger pays rewards only for work this replay accepts, so it is part of the
 * public mechanism. Creating receipts, the receipt log and consent grants are built on top of it.
 */

import { ReceiptError, hashOf, verifyObject, type Json, type Signed } from './signed.js';

// ── evidence levels and processing modes ────────────────────────────────────────────────────────────────────────

/** A: raw data stays on the contributor's device. B: a named operator runtime. C: a hosted third-party model. */
export type ProcessingMode = 'local' | 'controlled' | 'external';
export const PROCESSING_MODES: readonly ProcessingMode[] = ['local', 'controlled', 'external'];

export type EvidenceLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export type ReceiptEvent = 'received' | 'consented' | 'admitted' | 'job_started' | 'applied' | 'evaluated' | 'settled';

const EVENT_LEVEL: Record<ReceiptEvent, EvidenceLevel> = {
  received: 0, consented: 1, admitted: 2, job_started: 3, applied: 4, evaluated: 5, settled: 6,
};

export const evidenceLevelOf = (event: ReceiptEvent): EvidenceLevel => EVENT_LEVEL[event];

/** The highest level a mode can honestly claim. External providers expose no internals, so E1 at most. */
export const maxEvidenceLevel = (mode: ProcessingMode): EvidenceLevel => (mode === 'external' ? 1 : 6);

/** The one-word name of each level. */
export const EVIDENCE_NAME: Record<EvidenceLevel, string> = {
  0: 'submitted', 1: 'valid', 2: 'admitted', 3: 'fetched', 4: 'consumed', 5: 'evaluated', 6: 'settled',
};

/** What each level establishes, in plain words, for the person reading a receipt. */
export const EVIDENCE_LABEL: Record<EvidenceLevel, string> = {
  0: 'Submitted: a signed commitment exists',
  1: 'Valid: hash, rights and consent gates passed',
  2: 'Admitted: the version entered an authorized snapshot',
  3: 'Fetched: a controlled job logged retrieval or batch access',
  4: 'Consumed: training-loop input capture linked it to steps',
  5: 'Evaluated: a declared model comparison was recorded',
  6: 'Settled: the dispute window closed; the entitlement is committed',
};

// ── receipt body ────────────────────────────────────────────────────────────────────────────────────────────────

export interface ReceiptBody {
  readonly [k: string]: Json;
  readonly schema: 'receipt_v1';
  /** Position in the log, starting at 0 and increasing by exactly 1. */
  readonly seq: number;
  /** Hash of the previous receipt in the log, or null for the first. */
  readonly prev: string | null;
  readonly contribution_commitment: string;
  readonly consent_policy_hash: string;
  readonly processing_mode: ProcessingMode;
  readonly model_manifest_hash: string | null;
  readonly job_id: string | null;
  readonly dataset_root: string | null;
  readonly event_type: ReceiptEvent;
  readonly sample_count_commitment: string | null;
  readonly checkpoint_before: string | null;
  readonly checkpoint_after: string | null;
  readonly timestamp_start: number;
  readonly timestamp_end: number;
  /** Unique per receipt; a repeated nonce is a replay. */
  readonly nonce: string;
}

export type EvidenceReceipt = Signed<'receipt_v1', ReceiptBody>;

export const receiptHash = (r: EvidenceReceipt): Promise<string> => hashOf({ kind: r.kind, body: r.body, signer: r.signer, sig: r.sig });

/** Rules that make a receipt's claim possible at all. Throws ReceiptError. */
export function checkReceiptClaim(b: ReceiptBody): void {
  if (!PROCESSING_MODES.includes(b.processing_mode)) throw new ReceiptError('unknown processing mode');
  if (!Object.hasOwn(EVENT_LEVEL, b.event_type)) throw new ReceiptError('unknown receipt event');
  const level = evidenceLevelOf(b.event_type);
  if (level > maxEvidenceLevel(b.processing_mode)) {
    throw new ReceiptError(`${b.processing_mode} mode cannot claim ${EVIDENCE_LABEL[level]} (E${level})`);
  }
  if (b.timestamp_end < b.timestamp_start) throw new ReceiptError('timestamp range runs backwards');
  if (level >= 3 && (b.job_id === null || b.model_manifest_hash === null || b.dataset_root === null)) {
    throw new ReceiptError('a job receipt names its job, model manifest and dataset root');
  }
  // E6 commits an entitlement; it names the batch it settled in sample_count_commitment (the batch's eligible root).
  if (b.event_type === 'settled' && b.sample_count_commitment === null) throw new ReceiptError('a settled receipt names the batch it settled in');
  if (b.event_type === 'applied') {
    if (b.checkpoint_before === null || b.checkpoint_after === null || b.sample_count_commitment === null) {
      throw new ReceiptError('an applied receipt names both checkpoints and commits to the sample count');
    }
    if (b.checkpoint_before === b.checkpoint_after) throw new ReceiptError('an applied receipt must change the checkpoint');
  }
}

export interface ChainReport {
  readonly ok: boolean;
  readonly problems: readonly string[];
  /** Highest evidence level reached per contribution commitment, among receipts that passed every check. */
  readonly levels: Readonly<Record<string, EvidenceLevel>>;
}

/**
 * What must come before a step, per contribution: a job starts only on admitted work, applies only in a job that
 * started, and is evaluated only after it applied in that same job. Received and consented have no prerequisite.
 */
const PREREQUISITE: Partial<Record<ReceiptEvent, ReceiptEvent>> = { job_started: 'admitted', applied: 'job_started', evaluated: 'applied' };
const stepKey = (event: ReceiptEvent, b: ReceiptBody): string =>
  `${event}|${b.contribution_commitment}|${event === 'admitted' ? '' : b.job_id ?? ''}`;

/** Replays a log from scratch: signatures, sequence, hash links, nonces, the claim rules and the E2→E5 order. */
export async function verifyReceiptChain(receipts: readonly EvidenceReceipt[], signer: string): Promise<ChainReport> {
  const problems: string[] = [];
  const levels: Record<string, EvidenceLevel> = {};
  const nonces = new Set<string>();
  const done = new Set<string>();
  let prev: string | null = null;
  for (const [i, r] of receipts.entries()) {
    const at = `receipt ${i}`;
    let good = true;
    const fail = (m: string): void => { problems.push(`${at}: ${m}`); good = false; };
    if (r.signer !== signer) fail('signed by someone else');
    else if (!(await verifyObject(r))) fail('bad signature');
    if (r.body.seq !== i) fail(`sequence ${r.body.seq}, expected ${i} (omitted or reordered)`);
    if (r.body.prev !== prev) fail('does not link to the previous receipt');
    if (nonces.has(r.body.nonce)) fail('replayed nonce');
    nonces.add(r.body.nonce);
    try { checkReceiptClaim(r.body); } catch (e) { fail((e as Error).message); }
    const before = Object.hasOwn(PREREQUISITE, r.body.event_type) ? PREREQUISITE[r.body.event_type] : undefined;
    if (before && !done.has(stepKey(before, r.body))) fail(`${r.body.event_type} without ${before} before it (a step was skipped)`);
    if (good) {
      done.add(stepKey(r.body.event_type, r.body));
      const level = evidenceLevelOf(r.body.event_type);
      const key = r.body.contribution_commitment;
      levels[key] = Math.max(levels[key] ?? 0, level) as EvidenceLevel;
    }
    prev = await receiptHash(r);
  }
  return { ok: problems.length === 0, problems, levels };
}
