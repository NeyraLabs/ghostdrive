import { describe, expect, it } from 'vitest';
import { chunkText } from '../memory/textChunks.js';

describe('chunkText with Indic sentence ends', () => {
  it('ends every chunk at a danda', () => {
    const s = '\u0906\u091C \u092E\u094C\u0938\u092E \u0905\u091A\u094D\u091B\u093E \u0939\u0948 ';
    const text = Array.from({ length: 40 }, (_, i) => `${s}${i}\u0964`).join(' ');
    for (const c of chunkText(text)) expect(c.endsWith('\u0964')).toBe(true);
  });
});
