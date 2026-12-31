import { describe, expect, it } from 'vitest';
import { fileNameKey, freeFileName } from '../filesDoc.js';

describe('names that never take the place of a file', () => {
  it('compares names the way a file system places them', () => {
    for (const n of ['./Finance/x.txt', 'Finance//x.txt', 'Finance\\x.txt', '/Finance/x.txt', 'finance/X.TXT']) expect(fileNameKey(n)).toBe(fileNameKey('Finance/x.txt'));
    expect(fileNameKey('Café.md')).toBe(fileNameKey('Café.md'));
    expect(fileNameKey('Finance/y.txt')).not.toBe(fileNameKey('Finance/x.txt'));
    // folds the way a case-insensitive volume does, beyond toLowerCase
    expect(fileNameKey('ΣΟΦΟΣ.txt')).toBe(fileNameKey('σοφος.txt'));
    expect(fileNameKey('\uFB01le.txt')).toBe(fileNameKey('file.txt'));
  });

  it('keeps a free name and marks a taken one, counting on when the mark is taken too', () => {
    const now = new Date('2026-11-12T14:05:00Z');
    expect(freeFileName('notes.md', ['other.md'], 'an agent', now)).toBe('notes.md');
    expect(freeFileName('Notes.md', ['notes.md'], 'an agent', now)).toBe('Notes (added by an agent 2026-11-12 14:05).md');
    expect(freeFileName('dir/README', ['dir/readme'], 'a connector', now)).toBe('dir/README (added by a connector 2026-11-12 14:05)');
    expect(freeFileName('a.md', ['a.md', 'a (added by an agent 2026-11-12 14:05).md'], 'an agent', now)).toBe('a (added by an agent 2026-11-12 14:05 2).md');
  });

  it('keeps a marked name short enough for a folder entry', () => {
    const long = `${'x'.repeat(250)}.md`;
    const put = freeFileName(long, [long], 'the agent browser', new Date('2026-11-12T14:05:00Z'));
    expect(put.length).toBeLessThan(255);
    expect(put.endsWith('(added by the agent browser 2026-11-12 14:05).md')).toBe(true);
    const nested = freeFileName(`dir/${'y'.repeat(250)}`, [`dir/${'y'.repeat(250)}`], 'an agent');
    expect(nested.startsWith('dir/')).toBe(true);
    expect(nested.split('/')[1]!.length).toBeLessThan(255);
  });

  it('keeps a marked non-ASCII name within the byte limit of a folder entry', () => {
    const now = new Date('2026-11-12T14:05:00Z');
    for (const long of [`${'é'.repeat(250)}.md`, `${'😀'.repeat(250)}.md`]) {
      const put = freeFileName(long, [long], 'an agent', now);
      expect(new TextEncoder().encode(put).length).toBeLessThan(255);
      expect(put.endsWith('(added by an agent 2026-11-12 14:05).md')).toBe(true);
      // no lone surrogate from cutting inside a code point
      expect(new TextDecoder().decode(new TextEncoder().encode(put))).toBe(put);
    }
  });

  it('keeps a marked name with a very long non-ASCII extension within the byte limit', () => {
    const now = new Date('2026-11-12T14:05:00Z');
    const name = 'a.' + '文'.repeat(80);
    const put = freeFileName(name, [name], 'an agent', now);
    expect(new TextEncoder().encode(put).length).toBe(231);
    expect(put.startsWith('a (added by an agent 2026-11-12 14:05).')).toBe(true);
    const duplicate = freeFileName(name, [name, put], 'an agent', now);
    expect(new TextEncoder().encode(duplicate).length).toBe(233);
    expect(duplicate.startsWith('a (added by an agent 2026-11-12 14:05 2).')).toBe(true);
    // no lone surrogate from cutting inside a code point
    expect(new TextDecoder().decode(new TextEncoder().encode(duplicate))).toBe(duplicate);
  });
});
