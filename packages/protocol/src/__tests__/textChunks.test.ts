import { describe, expect, it } from 'vitest';
import { chunkText } from '../memory/textChunks.js';

const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('chunkText', () => {
  it('never splits an astral character across a hard cut', () => {
    // the emoji straddles the 100-character cut: half of it in each chunk would be a lone
    // surrogate neither the embedding model nor the sealed snapshot can carry
    const text = `${'a'.repeat(99)}\u{1F600}${'b'.repeat(200)}`;
    for (const overlap of [0, 10, 50]) {
      const chunks = chunkText(text, { size: 100, overlap, min: 0 });
      for (const c of chunks) expect(c).not.toMatch(LONE);
      expect(chunks.join('')).toContain('\u{1F600}');
    }
  });

  it('keeps every astral character whole in a wall of them', () => {
    const chunks = chunkText('\u{1F600}'.repeat(300), { size: 100, overlap: 20, min: 0 });
    for (const c of chunks) expect(c).not.toMatch(LONE);
    expect(chunks[0]).toContain('\u{1F600}');
  });
});
