import { describe, expect, it } from 'vitest';
import { threadSources, type ChatDocLike } from '../memory/memorySources.js';

const good = { title: 'Good', updated: 5, entries: [{ role: 'user', text: 'hello' }, { role: 'assistant', text: 'hi' }] };

describe('threadSources tolerates malformed entries', () => {
  it('indexes valid threads and entries around damaged ones instead of throwing', () => {
    const chat = {
      threads: {
        a: good,
        b: { entries: [null, 'junk', { role: 'user', text: 42 }, { role: 'user', text: 'kept' }] },
        c: { entries: 'not-an-array' },
      },
    } as unknown as ChatDocLike;
    const sources = threadSources(chat);
    expect(sources.map((s) => s.ref)).toEqual(['thread:a', 'thread:b']);
    expect(sources[0]!.text).toBe('Me: hello\nAI: hi');
    expect(sources[1]!.text).toBe('Me: kept');
  });

  it('leaves a clean document unchanged', () => {
    const sources = threadSources({ threads: { a: good } });
    expect(sources).toEqual([{ ref: 'thread:a', kind: 'thread', title: 'Good', text: 'Me: hello\nAI: hi', updated: 5 }]);
  });
});
