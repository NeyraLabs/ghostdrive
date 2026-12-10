import { describe, expect, it } from 'vitest';
import { generateKeyPairFromSeed } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { base64urlEncode } from '@ghostdrive/protocol';
import { decodeBlob, isRendezvousEntry, MAX_ADDRS } from '../rendezvous.js';

describe('entries of a rendezvous reply', () => {
  it('keeps a well-formed entry and drops malformed ones a caller would throw on', async () => {
    const peer = peerIdFromPrivateKey(await generateKeyPairFromSeed('Ed25519', new Uint8Array(32).fill(7))).toString();
    const blob = base64urlEncode(new TextEncoder().encode('hello'));
    const good = { id: peer, addrs: ['/ip4/127.0.0.1/tcp/4001'], blob };
    expect(isRendezvousEntry(good)).toBe(true);
    expect(new TextDecoder().decode(decodeBlob(good.blob))).toBe('hello');
    // A reply comes from any connected peer: each of these used to reach callers, whose decodeBlob /
    // peerIdFromString then threw and took the valid entries of the same reply down with it.
    expect(isRendezvousEntry({ id: peer, addrs: [], blob: '!!!not-base64url!!!' })).toBe(false);
    expect(isRendezvousEntry({ id: 'not-a-peer', addrs: [], blob })).toBe(false);
    expect(isRendezvousEntry({ id: peer, addrs: [42], blob })).toBe(false);
    expect(isRendezvousEntry({ id: peer, addrs: Array(MAX_ADDRS + 1).fill('/ip4/127.0.0.1/tcp/4001'), blob })).toBe(false);
    expect(isRendezvousEntry(null)).toBe(false);
  });
});
