/**
 * Move a vault from one key ring to another, typically from a wallet-signature ring (legacy) to a random root with a
 * recovery phrase. A wallet signature of a fixed message can be phished by any site that asks for the same text,
 * so a vault that depends on it is only as safe as the user's caution with signing prompts.
 *
 *   files      every sealed VaultIndex record is opened with `from` and sealed again with `to`. Read capabilities
 *              carry their own content keys, so no file block is touched or re-uploaded.
 *   documents  each Automerge document is exported from the `from` store and merged into the `to` store, which
 *              writes it as a fresh snapshot under the new document keys.
 *
 * Nothing is deleted. Records and blocks sealed under `from` stay where they are, so a failed or interrupted move
 * loses nothing and can simply be run again (it is idempotent). Limit: copies of old blocks that already reached
 * other devices or nodes stay readable to whoever holds the old signature; rekeying protects what is written next.
 */

import type { KeyRing } from './crypto.js';
import type { DocStore } from './docstore.js';
import { VaultIndex, type VaultKV } from './vault.js';

export interface RekeyOptions {
  readonly from: KeyRing;
  readonly to: KeyRing;
  /** The device's sealed file records (both rings share one KV; records are keyed by key id). */
  readonly kv: VaultKV;
  /** Document stores for the two rings and the document ids to move. Omit to move files only. */
  readonly docs?: { readonly from: DocStore; readonly to: DocStore; readonly ids: readonly string[] };
  readonly onProgress?: (done: number, total: number) => void;
}

export interface RekeyReport {
  readonly files: number;
  /** Documents that had content under `from` and now exist under `to`. */
  readonly documents: readonly string[];
  /** Documents (or file records, under docId 'vault-index') that could not be read under `from`, with the reason. */
  readonly failed: readonly { readonly docId: string; readonly error: string }[];
}

export async function rekeyVault(opts: RekeyOptions): Promise<RekeyReport> {
  if (opts.from.keyId === opts.to.keyId) throw new Error('source and target key rings are the same');
  const source = new VaultIndex(opts.kv, opts.from);
  const target = new VaultIndex(opts.kv, opts.to);
  const entries = await source.list();
  // list() skips records it cannot open; count() does not. A gap means damaged records that would
  // otherwise vanish silently while the report claims success (and moveVault marks the old vault moved).
  const unreadable = (await source.count()) - entries.length;
  const ids = opts.docs?.ids ?? [];
  const total = entries.length + ids.length;
  let done = 0;

  for (const entry of entries) {
    await target.add(entry);
    opts.onProgress?.(++done, total);
  }

  const documents: string[] = [];
  const failed: { docId: string; error: string }[] = [];
  if (unreadable > 0) failed.push({ docId: 'vault-index', error: `${unreadable} file record(s) could not be read under the old key` });
  for (const docId of ids) {
    try {
      const saved = await opts.docs!.from.exportSaved(docId);
      if (saved) {
        await opts.docs!.to.mergeSaved(docId, saved);
        documents.push(docId);
      }
    } catch (err) {
      failed.push({ docId, error: err instanceof Error ? err.message : String(err) });
    }
    opts.onProgress?.(++done, total);
  }

  // Verify before reporting success: every file must be readable under the new ring.
  for (const entry of entries) {
    const back = await target.get(entry.cid);
    if (back?.capString !== entry.capString) throw new Error(`file record ${entry.cid} is not readable under the new key`);
  }
  return { files: entries.length, documents, failed };
}
