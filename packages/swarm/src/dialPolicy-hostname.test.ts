import { describe, expect, it } from 'vitest';
import { pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('a DNS name is judged by the host it names, not its spelling', () => {
  it('a trailing dot does not slip a local name past the wss suffix check', () => {
    // localhost. and nas.local. are the same hosts as localhost and nas.local; one dot used to
    // bypass the (local|lan|internal|localhost)$ check and let the page dial them over wss.
    for (const a of ['/dns4/localhost./tcp/443/wss', '/dns4/nas.local./tcp/443/wss', '/dns4/relay.internal./tcp/443/wss', '/dns4/NAS.LOCAL./tcp/443/wss']) {
      expect(pageMayDial(a + P), a).toBe(false);
    }
    expect(pageMayDial(`/dns4/relay.example.com./tcp/443/wss${P}`)).toBe(true);
  });

  it('the own node is still reachable over ws however localhost is spelled', () => {
    expect(pageMayDial(`/dns4/localhost/tcp/4370/ws${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/LOCALHOST./tcp/4370/ws${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/nas.local./tcp/4370/ws${P}`)).toBe(false);
  });
});
