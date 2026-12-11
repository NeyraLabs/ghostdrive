import { describe, expect, it } from 'vitest';
import { MemoryIndex, type MemoryChunk } from '../memory/memoryIndex.js';

const chunk = (id: string): MemoryChunk => ({ id, ref: 'note:1', kind: 'note', title: id, text: id, updated: 1 });

describe('memory index search limit', () => {
  it('a negative limit returns nothing, not almost everything', () => {
    const index = new MemoryIndex('test', 2);
    index.replaceRef('note:1', 'fp', [chunk('a'), chunk('b'), chunk('c')], [
      new Float32Array([1, 0]), new Float32Array([0.8, 0.6]), new Float32Array([0, 1]),
    ]);
    const query = new Float32Array([1, 0]);
    expect(index.search(query, -1)).toEqual([]);
    expect(index.search(query, 0)).toEqual([]);
    expect(index.search(query, 1).map((h) => h.chunk.id)).toEqual(['a']);
  });
});
