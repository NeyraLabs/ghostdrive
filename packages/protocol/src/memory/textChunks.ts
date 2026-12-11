/**
 * Splits a text into passages for embedding: paragraph first, then sentences, so a chunk reads as a whole
 * thought; long runs are cut at `size` with `overlap` characters carried into the next chunk so a sentence on the
 * boundary is never lost. Pure, so it is testable.
 */

export interface ChunkOptions {
  /** Target characters per chunk. Default 600 (about 150 tokens; the model reads 512). */
  readonly size?: number;
  readonly overlap?: number;
  /** Chunks shorter than this are merged into the previous one. */
  readonly min?: number;
}

const SENTENCE = /(?<=[.!?。！？])\s+/u;

export function chunkText(text: string, opts: ChunkOptions = {}): string[] {
  // An unusable option (NaN, Infinity) falls back to its default: a NaN overlap made the hard-cut loop
  // step by NaN and drop the rest of a long passage, a NaN size made one chunk of the whole text.
  const usable = (v: number | undefined, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  const size = Math.max(100, usable(opts.size, 600));
  const overlap = Math.min(size / 2, Math.max(0, usable(opts.overlap, 80)));
  const min = Math.max(0, usable(opts.min, 120));
  const clean = text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  if (!clean) return [];
  const out: string[] = [];
  let current = '';
  const push = (): void => { if (current.trim()) out.push(current.trim()); current = ''; };
  const add = (piece: string): void => {
    if (piece.length > size) {
      // A sentence or a wall of text longer than a chunk: hard cuts with overlap.
      push();
      for (let i = 0; i < piece.length; i += size - overlap) out.push(piece.slice(i, i + size).trim());
      return;
    }
    if (current.length + piece.length + 1 > size) {
      const tail = current.slice(-overlap);
      push();
      current = tail.includes(' ') ? `${tail.slice(tail.indexOf(' ') + 1)} ` : '';
    }
    current += `${piece} `;
  };
  for (const para of clean.split(/\n{2,}/)) {
    if (para.length <= size) { add(para); if (current.length >= size * 0.7) push(); continue; }
    for (const sentence of para.split(SENTENCE)) add(sentence);
  }
  push();
  // Fold tiny tails into the previous chunk.
  const merged: string[] = [];
  for (const c of out) {
    const prev = merged[merged.length - 1];
    if (c.length < min && prev !== undefined && prev.length + c.length + 1 <= size * 1.3) merged[merged.length - 1] = `${prev} ${c}`;
    else merged.push(c);
  }
  return merged.filter((c) => c.length > 0);
}

/** A fast, stable fingerprint of a text (FNV-1a, two lanes), for "has this source changed since it was indexed". */
export function fingerprint(text: string): string {
  let a = 2166136261;
  let b = 0x811c9dc5 ^ 0x5bd1e995;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 16777619) >>> 0;
    b = Math.imul(b ^ ((c * 31 + i) & 0xffff), 16777619) >>> 0;
  }
  return `${a.toString(16)}${b.toString(16)}:${text.length}`;
}
