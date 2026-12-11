import { describe, expect, it } from 'vitest';
import { pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('a malformed DNS name is not a public relay', () => {
  it('refuses names no certificate could cover over wss', () => {
    for (const host of [
      '_relay.example.com',
      'relay_1.example.com',
      '-relay.example.com',
      'relay-.example.com',
      'relay..example.com',
      '.relay.example.com',
      `${'a'.repeat(64)}.example.com`,
      `${'a.'.repeat(130)}example.com`,
      'relay.123',
      'relay.0',
    ]) {
      const a = `/dns4/${host}/tcp/443/wss`;
      expect(pageMayDial(a + P), a).toBe(false);
    }
    expect(pageMayDial(`/dns6/_relay.example.com/tcp/443/tls/ws${P}`)).toBe(false);
    expect(pageMayDial(`/dnsaddr/relay..example.com/tcp/443/wss${P}`)).toBe(false);
  });

  it('still reaches well-formed public relays', () => {
    for (const host of [
      'relay.ghostdrive.com',
      'relay-1.ghostdrive.com',
      'xn--mnchen-3ya.de',
      'a.b.co',
      'relay.ghostdrive.com.',
      `${'a'.repeat(63)}.example.com`,
    ]) {
      const a = `/dns4/${host}/tcp/443/wss`;
      expect(pageMayDial(a + P), a).toBe(true);
    }
    expect(pageMayDial(`/ip4/127.0.0.1/tcp/4370/ws${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/nas.local/tcp/443/wss${P}`)).toBe(false);
  });
});
