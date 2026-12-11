import { describe, expect, it } from 'vitest';
import { pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('a DNS name the browser rewrites is not judged by its spelling', () => {
  it('refuses percent-escaped, non-ASCII and userinfo spellings over wss', () => {
    for (const host of [
      '%6cocalhost',
      'nas%2elocal',
      'relay%2eexample.com',
      'nas\u3002local',
      'nas\uff0elocal',
      'nas\uff61local',
      '\uff4cocalhost',
      'm\u00fcnchen.de',
      'relay.example.com@127.0.0.1',
      'relay.example.com@10.0.0.1',
    ]) {
      const a = `/dns4/${host}/tcp/443/wss`;
      expect(pageMayDial(a + P), a).toBe(false);
    }
    expect(pageMayDial(`/dns6/nas\u3002local/tcp/443/tls/ws${P}`)).toBe(false);
    expect(pageMayDial(`/dnsaddr/%6cocalhost/tcp/443/wss${P}`)).toBe(false);
  });

  it('still reaches plain ASCII public relays, punycode included', () => {
    for (const host of ['relay.ghostdrive.com', 'xn--mnchen-3ya.de', 'relay-1.ghostdrive.com']) {
      const a = `/dns4/${host}/tcp/443/wss`;
      expect(pageMayDial(a + P), a).toBe(true);
    }
    expect(pageMayDial(`/ip4/127.0.0.1/tcp/4370/ws${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/localhost/tcp/4370/ws${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/nas.local/tcp/443/wss${P}`)).toBe(false);
  });
});
