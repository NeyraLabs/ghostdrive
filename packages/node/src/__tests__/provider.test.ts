import { describe, expect, it } from 'vitest';
import { providerSetup } from '../provider.js';

const ESCROW = '0x' + '1'.repeat(40);
const REGISTRY = '0x' + '2'.repeat(40);

describe('providerSetup', () => {
  it('refuses a mistyped escrow, registry or rpc before provider.json is written', () => {
    for (const escrow of ['not-an-address', '0x123', '0x' + '0'.repeat(40), '']) {
      expect(() => providerSetup('https://rpc.example', escrow)).toThrow(/--escrow is a contract address/);
    }
    expect(() => providerSetup('https://rpc.example', ESCROW, '0xzz')).toThrow(/--registry is a contract address/);
    for (const rpc of ['not a url', 'ws://rpc.example', 'ftp://rpc.example', '']) {
      expect(() => providerSetup(rpc, ESCROW)).toThrow(/--rpc is an http\(s\) JSON-RPC URL/);
    }
  });
  it('keeps a setup the daemon can dial', () => {
    expect(providerSetup('https://rpc.example', ESCROW)).toEqual({ rpcUrl: 'https://rpc.example', escrow: ESCROW });
    expect(providerSetup('http://127.0.0.1:8545', ESCROW, REGISTRY))
      .toEqual({ rpcUrl: 'http://127.0.0.1:8545', escrow: ESCROW, registry: REGISTRY });
  });
});
