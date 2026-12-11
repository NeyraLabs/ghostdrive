import { describe, expect, it } from 'vitest';
import { PUBLIC_RELAYS, bootstrapFrom } from '../network.js';

describe('bootstrap list', () => {
  it('defaults to the public relays, honours "off" and explicit lists', () => {
    expect(bootstrapFrom(undefined)).toEqual([...PUBLIC_RELAYS]);
    expect(bootstrapFrom('  ')).toEqual([...PUBLIC_RELAYS]);
    expect(bootstrapFrom('off')).toEqual([]);
    expect(bootstrapFrom('/dns4/a/tcp/443/tls/ws/p2p/x, /dns4/b/tcp/443/tls/ws/p2p/y')).toEqual(['/dns4/a/tcp/443/tls/ws/p2p/x', '/dns4/b/tcp/443/tls/ws/p2p/y']);
  });
  it('every public relay is a secure WebSocket address with a peer id, so browsers on https can dial it', () => {
    for (const a of PUBLIC_RELAYS) expect(a).toMatch(/^\/dns4\/[a-z0-9.-]+\/tcp\/443\/tls\/ws\/p2p\/12D3KooW[1-9A-HJ-NP-Za-km-z]+$/);
  });
});

describe('public relays freeze', () => {
  it('is frozen: one caller cannot rewrite the default bootstrap list for everyone else', () => {
    expect(Object.isFrozen(PUBLIC_RELAYS)).toBe(true);
    expect(() => (PUBLIC_RELAYS as string[]).push('/dns4/evil.example/tcp/443/tls/ws/p2p/x')).toThrow();
    expect(bootstrapFrom(undefined)).toEqual([...PUBLIC_RELAYS]);
    expect(bootstrapFrom(undefined)).toHaveLength(2);
  });
});
