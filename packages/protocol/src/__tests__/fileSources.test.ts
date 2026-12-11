import { describe, expect, it } from 'vitest';
import { isIndexableFile } from '../memory/fileSources.js';

describe('indexable files', () => {
  it('a negative or NaN size is not indexable', () => {
    const base = { name: 'notes.txt', mime: 'text/plain' };
    expect(isIndexableFile({ ...base, size: -5 })).toBe(false);
    expect(isIndexableFile({ ...base, size: Number.NaN })).toBe(false);
    expect(isIndexableFile({ ...base, size: 0 })).toBe(false);
    expect(isIndexableFile({ ...base, size: 12 })).toBe(true);
  });
});
