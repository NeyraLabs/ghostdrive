import { describe, expect, it } from 'vitest';
import { DEVICES, KeyRing, REVOKED, meshProof, meshState, revokeDevice, sameMac, type MeshIdentityDoc } from '../index.js';

const n = (b: number): Uint8Array => new Uint8Array(32).fill(b);

describe('mesh keys and proofs', () => {
  it('derive the same key for the same vault and epoch, and another for another vault or epoch', async () => {
    const a = await KeyRing.fromRootMaterial(n(1));
    const a2 = await KeyRing.fromRootMaterial(n(1));
    const other = await KeyRing.fromRootMaterial(n(2));
    const proof = async (k: KeyRing, epoch: number) => meshProof(await k.meshKey(epoch), 'init', 'A', 'B', epoch, n(7), n(8));
    expect(sameMac(await proof(a, 0), await proof(a2, 0))).toBe(true);
    expect(sameMac(await proof(a, 0), await proof(other, 0))).toBe(false);
    expect(sameMac(await proof(a, 0), await proof(a, 1))).toBe(false);
    await expect(a.meshKey(-1)).rejects.toThrow();
  });

  it('bind the role, the prover, the verifier and both nonces', async () => {
    const k = await (await KeyRing.fromRootMaterial(n(3))).meshKey(0);
    const base = await meshProof(k, 'init', 'A', 'B', 0, n(1), n(2));
    for (const p of [
      await meshProof(k, 'resp', 'A', 'B', 0, n(1), n(2)), // reflected
      await meshProof(k, 'init', 'B', 'A', 0, n(1), n(2)), // swapped peers
      await meshProof(k, 'init', 'C', 'B', 0, n(1), n(2)), // relayed for another prover
      await meshProof(k, 'init', 'A', 'B', 0, n(9), n(2)), // replayed nonce
      await meshProof(k, 'init', 'A', 'B', 0, n(1), n(9)),
    ]) expect(sameMac(base, p)).toBe(false);
    await expect(meshProof(k, 'init', 'A', 'B', 0, new Uint8Array(8), n(2))).rejects.toThrow(/32 bytes/);
  });

  it('refuses a peer id carrying a newline, which could spell another prover/verifier pair', async () => {
    const k = await (await KeyRing.fromRootMaterial(n(4))).meshKey(0);
    // the proof message is newline-joined: ('A\nB', 'C') and ('A', 'B\nC') used to sign the same bytes
    await expect(meshProof(k, 'init', 'A\nB', 'C', 0, n(1), n(2))).rejects.toThrow(/newline/);
    await expect(meshProof(k, 'init', 'A', 'B\nC', 0, n(1), n(2))).rejects.toThrow(/newline/);
    await expect(meshProof(k, 'init', '', 'B', 0, n(1), n(2))).rejects.toThrow(/peer ids/);
    await expect(meshProof(k, 'init', 'A', 'B', Number.NaN, n(1), n(2))).rejects.toThrow(/epoch/);
    await expect(meshProof(k, 'init', 'A', 'B', -1, n(1), n(2))).rejects.toThrow(/epoch/);
  });
});

describe('revoking a device', () => {
  it('removes it, remembers its peer id and moves the vault to the next epoch', () => {
    const d: MeshIdentityDoc = { devices: { mac: { name: 'MacBook', peerId: 'peer-mac' }, phone: { name: 'iPhone' } }, meshEpoch: 2 };
    revokeDevice(d, 'mac', 100);
    expect(DEVICES.all(d)).toEqual({ phone: { name: 'iPhone' } });
    expect(REVOKED.all(d)).toEqual({ mac: { at: 100, name: 'MacBook', peerId: 'peer-mac' } });
    const s = meshState(d);
    expect(s.epoch).toBe(3);
    expect([...s.revokedPeers]).toEqual(['peer-mac']);
    expect([...s.revokedDevices]).toEqual(['mac']);
    expect(meshState(undefined)).toMatchObject({ epoch: 0 });
    expect(meshState({ meshEpoch: -4 }).epoch).toBe(0);
  });
});
