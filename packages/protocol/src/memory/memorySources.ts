/**
 * What goes into the memory index, read from the vault's documents: every note, every chat thread (the
 * person's words, their notes to self, the answers, what people sent them). Files come next (their text through an
 * extractor). Each source has a stable `ref` and a fingerprint, so only changed sources are re-embedded.
 */
import { CHAT_THREADS } from '../chatDoc.js';
import { chunkText, fingerprint } from './textChunks.js';
import type { MemoryChunk, MemoryGroup, MemoryKind } from './memoryIndex.js';

/** The shapes of the vault documents this reads (`notes:v1` and `chat:v1`), structurally. */
export type NotesDocLike = Record<string, { title?: unknown; body?: unknown; created?: unknown; updated?: unknown } | null | undefined>;
export interface ChatEntryLike { readonly id?: unknown; readonly role: string; readonly text: string; readonly at?: unknown }
export interface ChatThreadLike { readonly title?: unknown; readonly created?: unknown; readonly updated?: unknown; readonly entries?: readonly ChatEntryLike[]; readonly contact?: unknown; readonly imported?: unknown; readonly projectId?: unknown }
export interface ChatDocLike { readonly threads?: Record<string, ChatThreadLike | null | undefined>; readonly projects?: unknown }

export interface SourceDoc {
  readonly ref: string;
  readonly kind: MemoryKind;
  readonly title: string;
  readonly text: string;
  readonly updated: number;
  /** Set for a shared vault's content; the passages carry it so recall can say which group and open it there. */
  readonly group?: MemoryGroup;
}

/** The ref of a group's source: `group:<groupId>/<inner ref>`. */
export const groupRef = (groupId: string, inner: string): string => `group:${groupId}/${inner}`;

/** Splits a ref into its group (if any) and the inner "kind:id" part. */
export function parseRef(ref: string): { groupId?: string; kind: string; id: string } {
  const m = /^group:([^/]+)\/(.+)$/.exec(ref);
  const inner = m ? m[2]! : ref;
  const colon = inner.indexOf(':');
  const kind = colon < 0 ? inner : inner.slice(0, colon);
  const id = colon < 0 ? '' : inner.slice(colon + 1);
  return { ...(m ? { groupId: m[1]! } : {}), kind, id };
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export function noteSources(notes: NotesDocLike): SourceDoc[] {
  return Object.entries(notes)
    .filter((x): x is [string, NonNullable<NotesDocLike[string]>] => !!x[1] && typeof x[1] === 'object')
    .map(([id, n]) => ({ ref: `note:${id}`, kind: 'note' as const, title: str(n.title).trim() || 'Untitled note', text: `${str(n.title)}\n${str(n.body)}`.trim(), updated: num(n.updated) }))
    .filter((s) => s.text.length > 0);
}

function line(e: ChatEntryLike): string {
  if (e.role === 'system') return '';
  const text = e.text.trim();
  if (!text) return '';
  if (e.role === 'user') return `Me: ${text}`;
  if (e.role === 'assistant') return `AI: ${text}`;
  if (e.role === 'note') return `Note: ${text}`;
  if (e.role === 'peer') return `Them: ${text}`;
  return text;
}

export function threadSources(chat: ChatDocLike): SourceDoc[] {
  // both shapes: `thread:<id>` top-level keys and the legacy `threads` map (chatDoc.ts)
  return Object.entries(CHAT_THREADS.all(chat))
    .filter((x): x is [string, ChatThreadLike] => !!x[1] && typeof x[1] === 'object')
    .map(([id, t]) => {
      const text = (t.entries ?? []).map(line).filter(Boolean).join('\n');
      return { ref: `thread:${id}`, kind: 'thread' as const, title: str(t.title).trim() || 'Thread', text, updated: num(t.updated) };
    })
    .filter((s) => s.text.length > 0);
}

/** A group's notes as sources, under the group's ref prefix and carrying the group. */
export function groupNoteSources(group: MemoryGroup, notes: NotesDocLike): SourceDoc[] {
  return noteSources(notes).map((s) => ({ ...s, ref: groupRef(group.id, s.ref), group }));
}

/** Passages of one source, with ids stable across runs for the same text. */
export function chunksOf(source: SourceDoc): MemoryChunk[] {
  return chunkText(source.text).map((text, i) => ({
    id: `${source.ref}#${i}`, ref: source.ref, kind: source.kind, title: source.title, text, updated: source.updated,
    ...(source.group ? { group: source.group } : {}),
  }));
}

export function fingerprintOf(source: SourceDoc): string {
  // The group name rides on every chunk and recall attributes passages by it, so a renamed group must
  // re-index even when the note itself is untouched. Personal sources keep the plain title+text form.
  return source.group
    ? fingerprint(JSON.stringify([source.group.id, source.group.name, source.title, source.text]))
    : fingerprint(`${source.title}\n${source.text}`);
}
