import { describe, expect, it } from 'vitest';
import { meshServicePort } from '../mesh.js';

describe('meshServicePort', () => {
  it('refuses a port that is not decimal text, naming the range', () => {
    for (const port of ['0x1F90', '1e4', '11434.0', '+11434', ' 11434', '0', '65536', '-1', 'abc', '']) {
      expect(() => meshServicePort(port)).toThrow(/port must be 1–65535/);
    }
  });

  it('keeps a decimal port, at the edges', () => {
    expect(meshServicePort('11434')).toBe(11434);
    expect(meshServicePort('1')).toBe(1);
    expect(meshServicePort('65535')).toBe(65535);
  });
});
