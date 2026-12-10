import { describe, expect, it } from 'vitest';
import { localNodeTarget, loopbackTarget, nodeBindHost } from '../nodeProof';

// the client must name exactly the address the node's socket signs (packages/node api.ts localAddressOf)
describe('the one address a node on this computer is dialled and proved at', () => {
  it('writes loopback URLs as the node writes its socket address', () => {
    expect(loopbackTarget('http://localhost:5369/')).toEqual({ base: 'http://127.0.0.1:5369', address: '127.0.0.1:5369' });
    expect(loopbackTarget('http://0.0.0.0:5369')?.address).toBe('127.0.0.1:5369');
    expect(loopbackTarget('http://[::ffff:127.0.0.2]:1')?.address).toBe('127.0.0.2:1');
    expect(loopbackTarget('http://[::1]:1')?.address).toBe('[::1]:1');
    expect(loopbackTarget('http://127.0.0.1')?.address).toBe('127.0.0.1:80');
    expect(loopbackTarget('https://node.example.ts.net')).toBeNull();
    expect(loopbackTarget('http://192.168.1.5:5369')).toBeNull();
  });

  it('takes a repository config the same way, LAN and VPN IPs included', () => {
    expect(localNodeTarget(undefined, undefined)).toEqual({ base: 'http://127.0.0.1:5369', address: '127.0.0.1:5369' });
    for (const h of ['0.0.0.0', '::', '[::]', '0:0:0:0:0:0:0:0', '::ffff:0.0.0.0', '::ffff:0:0', 'localhost', 'LOCALHOST.', 'app.localhost']) expect(localNodeTarget(h, 1).address).toBe('127.0.0.1:1');
    expect(localNodeTarget('192.168.1.5', 80)).toEqual({ base: 'http://192.168.1.5:80', address: '192.168.1.5:80' });
    expect(localNodeTarget('[::1]', 2).address).toBe('[::1]:2');
    expect(localNodeTarget('0:0:0:0:0:0:0:1', 2).address).toBe('[::1]:2');
    expect(localNodeTarget('::ffff:100.64.0.2', 2).address).toBe('100.64.0.2:2');
    expect(localNodeTarget('fe80::1%en0', 2).address).toBe('[fe80::1]:2');
  });

  it('binds localhost as 127.0.0.1, where the clients dial it', () => {
    expect(nodeBindHost('localhost')).toBe('127.0.0.1');
    expect(nodeBindHost('a.localhost')).toBe('127.0.0.1');
    expect(nodeBindHost('0.0.0.0')).toBe('0.0.0.0');
    expect(nodeBindHost('192.168.1.5')).toBe('192.168.1.5');
  });
});
