import { describe, expect, it } from 'vitest';
import { CHAT_PROJECTS, CHAT_THREADS } from '../chatDoc.js';

describe('chat document collections', () => {
  it('are frozen, so their prefixes cannot be respelled onto each other', () => {
    expect(Object.isFrozen(CHAT_THREADS)).toBe(true);
    expect(Object.isFrozen(CHAT_PROJECTS)).toBe(true);
    expect(() => { (CHAT_THREADS as { prefix: string }).prefix = 'project:'; }).toThrow();
    expect(CHAT_THREADS.prefix).toBe('thread:');
    expect(CHAT_PROJECTS.prefix).toBe('project:');
  });

  it('still keep threads and projects apart, legacy maps included', () => {
    const d: Record<string, unknown> = { threads: { old: { title: 'old' } }, projects: { p1: { name: 'p' } } };
    CHAT_THREADS.put(d, 't1', { title: 't' });
    expect(Object.keys(CHAT_THREADS.all(d)).sort()).toEqual(['old', 't1']);
    expect(Object.keys(CHAT_PROJECTS.all(d))).toEqual(['p1']);
  });
});
