/**
 * The Vault's file list as a synced Automerge document (`files:v1`), so it survives the loss of a device and
 * follows the user to every device. It holds read capabilities, so it lives only inside DocStore's encrypted blocks.
 * Removals are tombstones (`removed: true`), so a file removed on one device does not come back from another.
 */

import type { VaultEntry } from './vault.js';

export const FILES_DOC = 'files:v1';

export interface FileRecord {
  cap: string;
  name: string;
  mime: string;
  size: number;
  chunks: number;
  created: number;
  pinned?: string[];
  removed?: boolean;
  updated: number;
  /**
   * The Drive folder or project (a page id in `notes:v1`) the person put the file in; absent at the top level. Only
   * a client writes it, and `upsertFileRecord` never touches it, so a device on an older build keeps it as it is.
   */
  folder?: string;
}

export type FilesDoc = Record<string, FileRecord>;

/** Adds or updates a file inside an Automerge change callback. Only changed fields are written. */
export function upsertFileRecord(d: FilesDoc, e: VaultEntry, now = Date.now()): void {
  const cur = d[e.cid];
  if (!cur) {
    const rec: FileRecord = { cap: e.capString, name: e.name, mime: e.mime, size: e.size, chunks: e.chunks, created: e.created, updated: now };
    if (e.pinned?.length) rec.pinned = [...e.pinned];
    d[e.cid] = rec;
    return;
  }
  let changed = false;
  const set = <K extends keyof FileRecord>(k: K, v: FileRecord[K]): void => { if (cur[k] !== v) { cur[k] = v; changed = true; } };
  set('cap', e.capString); set('name', e.name); set('mime', e.mime); set('size', e.size); set('chunks', e.chunks); set('created', e.created);
  const pinned = e.pinned?.length ? [...e.pinned].sort() : undefined;
  if (JSON.stringify(cur.pinned ? [...cur.pinned].sort() : undefined) !== JSON.stringify(pinned)) {
    if (pinned) cur.pinned = pinned; else delete cur.pinned;
    changed = true;
  }
  if (cur.removed) { delete cur.removed; changed = true; }
  if (changed) cur.updated = now;
}

export function removeFileRecord(d: FilesDoc, cid: string, now = Date.now()): void {
  const cur = d[cid];
  if (cur && !cur.removed) { cur.removed = true; cur.updated = now; }
}

export interface FilesView {
  readonly live: VaultEntry[];
  readonly removed: string[];
}

/** Splits the document into live entries and removed CIDs, skipping malformed records. */
export function readFilesDoc(doc: FilesDoc): FilesView {
  const live: VaultEntry[] = [];
  const removed: string[] = [];
  for (const [cid, r] of Object.entries(doc)) {
    if (!r || typeof r !== 'object' || typeof r.cap !== 'string') continue;
    if (r.removed) { removed.push(cid); continue; }
    live.push({
      cid, capString: r.cap, name: String(r.name), mime: String(r.mime), size: Number(r.size), chunks: Number(r.chunks),
      created: Number(r.created), ...(Array.isArray(r.pinned) && r.pinned.length ? { pinned: r.pinned.map(String) } : {}),
    });
  }
  return { live, removed };
}

/**
 * The key two vault names share when file-system sync would put them at the same place: '\' and '/'
 * are one separator, '' and '.' segments drop out, case and Unicode form are ignored. The newest live record per
 * place wins there, so a write that must never replace a file compares names by this key.
 */
export function fileNameKey(name: string): string {
  // upper then lower folds what APFS treats as one name and toLowerCase alone does not (final sigma, ligatures)
  return name.replace(/\\/g, '/').split('/').filter((p) => p !== '' && p !== '.').join('/').normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
}

const utf8 = new TextEncoder();

/** `s` cut to at most `maxBytes` of UTF-8, never inside a code point. */
function truncateUtf8(s: string, maxBytes: number): string {
  if (utf8.encode(s).length <= maxBytes) return s;
  let out = '';
  let bytes = 0;
  for (const ch of s) {
    const n = utf8.encode(ch).length;
    if (bytes + n > maxBytes) break;
    out += ch;
    bytes += n;
  }
  return out;
}

/**
 * `name` when no file in `taken` sits at the same place, else a name next to it that says who added it:
 * `report (added by an agent 2026-11-12 14:05).md`, with a number when that is taken too. For writes nobody approved
 * file by file (agents, connectors, browser downloads): they never take the place of the person's file.
 */
export function freeFileName(name: string, taken: Iterable<string>, by: string, now = new Date()): string {
  const keys = new Set<string>();
  for (const t of taken) keys.add(fileNameKey(t));
  if (!keys.has(fileNameKey(name))) return name;
  const dot = name.lastIndexOf('.');
  const slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
  const rawExt = dot > slash + 1 ? name.slice(dot) : '';
  const stamp = now.toISOString().slice(0, 16).replace('T', ' ');
  const marker = ` (added by ${by} ${stamp})`;
  // the marked last segment stays well under the 255 bytes a folder entry allows, or a file manager could not
  // place it at all; the budget is bytes, so a long non-ASCII name is cut by UTF-8 length, not character count
  // A very long "extension" would otherwise carry the marked name past the limit on its own, so cap it
  // to the budget left after the marker, reserving room for the stem and a duplicate count; ordinary
  // extensions fit that budget and pass through unchanged.
  const ext = truncateUtf8(rawExt, Math.max(1, 240 - utf8.encode(marker).length - 10));
  const room = Math.max(1, 240 - utf8.encode(marker).length - utf8.encode(ext).length - 4);
  const full = dot > slash + 1 ? name.slice(0, dot) : name;
  const stem = full.slice(0, slash + 1) + truncateUtf8(full.slice(slash + 1), room);
  let put = `${stem}${marker}${ext}`;
  for (let n = 2; keys.has(fileNameKey(put)); n++) put = `${stem} (added by ${by} ${stamp} ${n})${ext}`;
  return put;
}

/** The names of the live files in a `files:v1` document. */
export function liveFileNames(doc: FilesDoc): string[] {
  return readFilesDoc(doc).live.map((e) => e.name);
}
