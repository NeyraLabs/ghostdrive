/**
 * Files in the Drive as memory sources: the ones whose text an extractor can read (text, Markdown, CSV,
 * JSON, PDF, DOCX) up to its size limit. A file's content id is its fingerprint: the same bytes are never read twice,
 * a changed file is a new id. Reading and extraction happen on the device; the index stores the text passages.
 */
import type { VaultEntry } from '../vault.js';
import { groupRef, type SourceDoc } from './memorySources.js';
import type { MemoryGroup } from './memoryIndex.js';

const MAX_FILE_BYTES = 25 * 1024 * 1024;
const TEXT_TYPES = /^(text\/|application\/(json|xml|x-yaml|yaml|csv|x-ndjson|pdf|vnd\.openxmlformats-officedocument\.wordprocessingml\.document))/i;
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|xml|yml|yaml|log|html?|pdf|docx)$/i;

export function isIndexableFile(entry: Pick<VaultEntry, 'name' | 'mime' | 'size'>): boolean {
  if (!(entry.size > 0) || entry.size > MAX_FILE_BYTES) return false;
  return TEXT_TYPES.test(entry.mime) || TEXT_EXT.test(entry.name);
}

export const fileRef = (cid: string): string => `file:${cid}`;

/** The source for one file once its text is known (empty text: the file is remembered as unreadable). */
export function fileSource(entry: Pick<VaultEntry, 'cid' | 'name' | 'created'>, text: string): SourceDoc {
  return { ref: fileRef(entry.cid), kind: 'file', title: entry.name, text: text.trim() ? `${entry.name}\n${text.trim()}` : '', updated: entry.created };
}

export const groupFileRef = (groupId: string, cid: string): string => groupRef(groupId, fileRef(cid));

/** The source for a file shared in a group: the same text, under the group's ref and carrying the group. */
export function groupFileSource(group: MemoryGroup, entry: Pick<VaultEntry, 'cid' | 'name' | 'created'>, text: string): SourceDoc {
  return { ...fileSource(entry, text), ref: groupFileRef(group.id, entry.cid), group };
}
