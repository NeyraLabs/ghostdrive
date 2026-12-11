import { describe, expect, it } from 'vitest';
import { chunkText } from '../memory/textChunks.js';

describe('chunkText options', () => {
  it('an unusable overlap or size falls back instead of losing the rest of the text', () => {
    const long = '0123456789'.repeat(50);
    const chunks = chunkText(long, { size: 100, overlap: Number.NaN, min: 0 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[chunks.length - 1]).toContain('0123456789');
    expect(chunks.join('').length).toBeGreaterThanOrEqual(long.length);
    const sized = chunkText('word '.repeat(500), { size: Number.NaN, min: 0 });
    expect(sized.length).toBeGreaterThan(1);
    expect(Math.max(...sized.map((c) => c.length))).toBeLessThanOrEqual(780);
    expect(chunkText(long, { size: 100, overlap: Number.POSITIVE_INFINITY, min: 0 }).length).toBeGreaterThan(1);
  });
});
