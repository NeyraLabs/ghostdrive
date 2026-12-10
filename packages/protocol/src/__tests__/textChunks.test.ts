import { describe, expect, it } from 'vitest';
import { chunkText } from '../memory/textChunks.js';

describe('chunkText', () => {
  it('carries nothing into the next chunk when overlap is 0', () => {
    const first = `alpha ${'a'.repeat(54)}`;
    const second = `bravo ${'b'.repeat(54)}`;
    expect(chunkText(`${first}\n\n${second}`, { size: 100, overlap: 0, min: 0 })).toEqual([first, second]);
  });
});
