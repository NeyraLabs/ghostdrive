import { describe, expect, it } from 'vitest';
import { pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('a numeric DNS host is judged by the IPv4 address a browser reads', () => {
  it('refuses private and loopback addresses in hex, octal, integer and short spellings', () => {
    for (const host of [
      '0x7f.0.0.1',
      '0177.0.0.1',
      '2130706433',
      '2130706433.',
      '127.1',
      '0177.1',
      '0x7f000001',
      '3232235521',
      '0300.0250.0.1',
      '0xa.0.0.1',
      '10.0.0.1',
      '999.1.1.1',
      '08.0.0.1',
      '1.2.3.4.5',
    ]) {
      const a = `/dns4/${host}/tcp/443/wss`;
      expect(pageMayDial(a + P), a).toBe(false);
    }
    expect(pageMayDial(`/dns6/0x7f.0.0.1/tcp/443/tls/ws${P}`)).toBe(false);
    expect(pageMayDial(`/dnsaddr/2130706433/tcp/443/wss${P}`)).toBe(false);
  });

  it('still reaches public addresses and ordinary relay names', () => {
    for (const host of ['8.8.8.8', '0x08080808', '134744072', 'relay.ghostdrive.com', '123.relay.ghostdrive.com']) {
      const a = `/dns4/${host}/tcp/443/wss`;
      expect(pageMayDial(a + P), a).toBe(true);
    }
    expect(pageMayDial(`/ip4/127.0.0.1/tcp/4370/ws${P}`)).toBe(true);
    expect(pageMayDial(`/ip4/10.55.0.4/tcp/443/wss${P}`)).toBe(false);
  });
});
