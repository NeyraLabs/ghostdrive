import { describe, expect, it } from 'vitest';
import { readCapped } from '../mcp.js';

describe('readCapped (ghostdrive_read download cap)', () => {
  it('stops at the cap and cancels the rest of a large body instead of buffering it whole', async () => {
    let pulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(64 * 1024).fill(0x61);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        if (pulled > 100) { controller.close(); return; }
        controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    });
    const { bytes, truncated } = await readCapped(new Response(body), 256 * 1024);
    expect(truncated).toBe(true);
    expect(bytes.length).toBe(256 * 1024);
    expect(cancelled).toBe(true);
    // only the chunks up to the cap (plus at most one lookahead) were ever pulled from the source
    expect(pulled).toBeLessThanOrEqual(6);
  });

  it('returns a body that fits whole, untruncated', async () => {
    const { bytes, truncated } = await readCapped(new Response('hello'), 256 * 1024);
    expect(truncated).toBe(false);
    expect(new TextDecoder().decode(bytes)).toBe('hello');
  });

  it('a body of exactly the cap is not truncated', async () => {
    const { bytes, truncated } = await readCapped(new Response(new Uint8Array(1024).fill(0x62)), 1024);
    expect(truncated).toBe(false);
    expect(bytes.length).toBe(1024);
  });
});
