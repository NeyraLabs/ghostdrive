import { describe, expect, it } from 'vitest';
import { keywordScore, slugify } from '../client.js';

describe('Bengali and Hindi text', () => {
  const bn = '\u09AC\u09BE\u09A1\u09BC\u09BF \u09AD\u09BE\u09A1\u09BC\u09BE';
  const hi = '\u0915\u093F\u0930\u093E\u092F\u093E';
  it('matches keywords with vowel signs', () => {
    expect(keywordScore(bn, `${bn} 5`)).toBe(1);
    expect(keywordScore(hi, `${hi} 5`)).toBe(1);
  });
  it('keeps a word whole in a file name', () => {
    expect(slugify('\u09AA\u09BE\u09B8\u09AA\u09CB\u09B0\u09CD\u099F')).not.toContain('-');
  });
});
