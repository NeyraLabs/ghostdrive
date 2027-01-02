import { describe, expect, it } from 'vitest';
import { chunkText } from '../textChunks.js';

describe('chunkText with zero overlap', () => {
  const first = 'alpha bravo charlie delta echo foxtrot golf hotel india';
  const second = 'juliet kilo lima mike november oscar papa quebec romeo';
  const text = first + '\n\n' + second;

  it('does not repeat text from the preceding paragraph', () => {
    expect(chunkText(text, { size: 100, overlap: 0, min: 0 })).toEqual([first, second]);
  });

  it('treats a negative overlap as zero', () => {
    expect(chunkText(text, { size: 100, overlap: -1, min: 0 })).toEqual([first, second]);
  });

  it('preserves the existing positive-overlap behavior', () => {
    expect(chunkText(text, { size: 100, overlap: 20, min: 0 })).toEqual([
      first,
      'golf hotel india  ' + second,
    ]);
  });
});
