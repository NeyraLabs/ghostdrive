/**
 * File manifests and read-capabilities.
 *
 * A manifest is canonical JSON (sorted keys, no whitespace) so that identical content always produces an
 * identical manifest block (no timestamps: time belongs in the local index, so equal content + name + mime
 * gives a stable capability). It is only ever stored encrypted; the clear structure below is what a key
 * holder sees after decryption.
 */

import { z } from 'zod';
import { isCID, parseCID } from './cid.js';
import { base64urlDecode, base64urlEncode, KEY_LENGTH, type KeyPolicy } from './crypto.js';
import { CHUNKING_ALGO, IPFS_LEAF_MAX, MAX_PLAINTEXT_CHUNK, validateChunking } from './chunker.js';

export const MANIFEST_VERSION = 3 as const;

const cidSchema = z.string().refine(isCID, 'invalid CID');

export const chunkRefSchema = z.object({
  cid: cidSchema,
  size: z.number().int().nonnegative().max(IPFS_LEAF_MAX),
  /** base64url 32-byte per-chunk key (convergent policy, protocol v3.1). Absent: the chunk uses the file key. */
  k: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
});

/**
 * Max chunk references stored in one block (manifest or list). ~75 bytes each in canonical JSON, so
 * 2000 refs ≈ 150 KiB, safely under the 256 KiB leaf. Two levels cover ≈ 2000 × 2000 × 128 KiB ≈ 500 GB.
 */
export const MAX_REFS_PER_BLOCK = 2000;

export const listRefSchema = z.object({
  cid: cidSchema,
  /** number of chunk refs inside this list block */
  count: z.number().int().positive().max(MAX_REFS_PER_BLOCK),
});

export const chunkListSchema = z.array(chunkRefSchema).min(1).max(MAX_REFS_PER_BLOCK);

export const fileManifestSchema = z.object({
  v: z.literal(MANIFEST_VERSION),
  type: z.literal('file'),
  name: z.string().max(1024),
  mime: z.string().max(255),
  size: z.number().int().nonnegative(),
  /** hex sha-256 of the plaintext file */
  plaintextHash: z.string().regex(/^[0-9a-f]{64}$/),
  /** Inline chunk refs (small files). Empty when `lists` is used. */
  chunks: z.array(chunkRefSchema).max(MAX_REFS_PER_BLOCK),
  /** Encrypted chunk-list blocks, in order (large files). */
  lists: z.array(listRefSchema).max(MAX_REFS_PER_BLOCK).optional(),
  chunking: z.object({
    algo: z.literal(CHUNKING_ALGO),
    min: z.number().int().positive(),
    avg: z.number().int().positive(),
    max: z.number().int().positive().max(MAX_PLAINTEXT_CHUNK),
  }).refine((c) => {
    try { validateChunking(c); return true; } catch { return false; }
  }, { message: 'chunking parameters are not usable by gear-cdc-v1' }),
  enc: z.object({
    algo: z.literal('AES-256-GCM'),
    policy: z.union([z.literal('convergent'), z.literal('random')]),
  }),
}).refine((m) => (m.lists === undefined ? m.chunks.length > 0 : m.chunks.length === 0 && m.lists.length > 0), {
  message: 'a manifest has either inline chunks or chunk lists, not both',
});

export type ChunkRef = z.infer<typeof chunkRefSchema>;
export type ListRef = z.infer<typeof listRefSchema>;
export type FileManifest = z.infer<typeof fileManifestSchema>;

export class ManifestError extends Error {
  override readonly name = 'ManifestError';
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(',')}}`;
}

const te = new TextEncoder();
const td = new TextDecoder();

export function encodeManifest(manifest: FileManifest): Uint8Array {
  const parsed = fileManifestSchema.safeParse(manifest);
  if (!parsed.success) throw new ManifestError(parsed.error.issues.map((i) => i.message).join('; '));
  return te.encode(canonicalize(parsed.data));
}

/** Number of data chunks in a file, whether refs are inline or in list blocks. */
export function chunkCount(m: FileManifest): number {
  return m.lists ? m.lists.reduce((s, l) => s + l.count, 0) : m.chunks.length;
}

/** Number of blocks a file occupies: manifest + list blocks + chunks. */
export function blockCount(m: FileManifest): number {
  return 1 + (m.lists?.length ?? 0) + chunkCount(m);
}

export function encodeChunkList(refs: readonly ChunkRef[]): Uint8Array {
  const parsed = chunkListSchema.safeParse(refs);
  if (!parsed.success) throw new ManifestError(parsed.error.issues.map((i) => i.message).join('; '));
  return te.encode(canonicalize(parsed.data));
}

export function decodeChunkList(bytes: Uint8Array): ChunkRef[] {
  let raw: unknown;
  try { raw = JSON.parse(td.decode(bytes)); } catch { throw new ManifestError('chunk list is not JSON'); }
  const parsed = chunkListSchema.safeParse(raw);
  if (!parsed.success) throw new ManifestError('invalid chunk list');
  return parsed.data;
}

export function decodeManifest(bytes: Uint8Array): FileManifest {
  let raw: unknown;
  try { raw = JSON.parse(td.decode(bytes)); } catch { throw new ManifestError('manifest is not JSON'); }
  const parsed = fileManifestSchema.safeParse(raw);
  if (!parsed.success) throw new ManifestError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return parsed.data;
}

// ───────────────────────────── read capabilities ─────────────────────────────

export const CAP_PREFIX = 'drive369:v3:';

export interface ReadCap {
  /** CID of the encrypted manifest block. */
  readonly cid: string;
  /** 32-byte content key. Whoever holds this can read the file. */
  readonly key: Uint8Array;
}

export function formatCap(cap: ReadCap): string {
  parseCID(cap.cid);
  if (cap.key.length !== KEY_LENGTH) throw new ManifestError('cap key must be 32 bytes');
  return `${CAP_PREFIX}${cap.cid}:${base64urlEncode(cap.key)}`;
}

export function parseCap(text: string): ReadCap {
  const t = text.trim();
  if (!t.startsWith(CAP_PREFIX)) throw new ManifestError('not a drive369 v3 read capability');
  const rest = t.slice(CAP_PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0) throw new ManifestError('malformed capability');
  const cid = rest.slice(0, sep);
  parseCID(cid);
  let key: Uint8Array;
  try { key = base64urlDecode(rest.slice(sep + 1)); } catch { throw new ManifestError('malformed capability key'); }
  if (key.length !== KEY_LENGTH) throw new ManifestError('capability key must be 32 bytes');
  return { cid, key };
}

export function isCap(text: unknown): text is string {
  if (typeof text !== 'string') return false;
  try { parseCap(text); return true; } catch { return false; }
}

export type { KeyPolicy };
