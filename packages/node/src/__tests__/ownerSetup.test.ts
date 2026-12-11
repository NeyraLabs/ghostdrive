import { describe, expect, it } from 'vitest';
import { ownerSetup } from '../owner.js';

const ESCROW = '0x' + '1'.repeat(40);
const REGISTRY = '0x' + '2'.repeat(40);
const TOKEN = '0x' + '3'.repeat(40);
const ZERO = '0x' + '0'.repeat(40);

describe('ownerSetup', () => {
  it('refuses a mistyped rpc or a zero contract address before owner.json is rewritten', () => {
    for (const rpc of ['not a url', 'ws://rpc.example', 'ftp://rpc.example', '']) {
      expect(() => ownerSetup(rpc, ESCROW, REGISTRY, TOKEN)).toThrow(/--rpc is an http\(s\) JSON-RPC URL/);
    }
    expect(() => ownerSetup('https://rpc.example', ZERO, REGISTRY, TOKEN)).toThrow(/--escrow is a contract address/);
    expect(() => ownerSetup('https://rpc.example', ESCROW, ZERO, TOKEN)).toThrow(/--registry is a contract address/);
    expect(() => ownerSetup('https://rpc.example', ESCROW, REGISTRY, ZERO)).toThrow(/--token is a contract address/);
    expect(() => ownerSetup('https://rpc.example', ESCROW, REGISTRY, TOKEN, ZERO)).toThrow(/--repair-vault is a contract address/);
    expect(() => ownerSetup('https://rpc.example', '0x123', REGISTRY, TOKEN)).toThrow(/--escrow is a contract address/);
  });

  it('keeps a setup the daemon can dial, trimming copy-paste padding around the rpc', () => {
    expect(ownerSetup(' https://rpc.example ', ESCROW, REGISTRY, TOKEN))
      .toEqual({ rpcUrl: 'https://rpc.example', escrow: ESCROW, registry: REGISTRY, token: TOKEN });
    expect(ownerSetup('http://127.0.0.1:8545', ESCROW, REGISTRY, TOKEN, ESCROW).repairVault).toBe(ESCROW);
  });
});
