import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import type { Hex } from 'viem';

const { viem } = await network.create();
const fixture = JSON.parse(readFileSync(new URL('./fixtures/drand-quicknet.json', import.meta.url), 'utf8')) as {
  rounds: { round: number; signature: string; randomness: string }[];
};

describe('drand quicknet verification (EIP-2537)', () => {
  it('accepts real quicknet signatures and their randomness is sha256(signature)', async () => {
    const probe = await viem.deployContract('DrandVerifier');
    for (const r of fixture.rounds) {
      assert.equal(await probe.read.verify([BigInt(r.round), `0x${r.signature}` as Hex]), true, `round ${r.round}`);
      assert.equal(createHash('sha256').update(Buffer.from(r.signature, 'hex')).digest('hex'), r.randomness);
    }
  });

  it('rejects a signature for another round, and a tampered or truncated one', async () => {
    const probe = await viem.deployContract('DrandVerifier');
    const [a, b] = fixture.rounds;
    assert.equal(await probe.read.verify([BigInt(b!.round), `0x${a!.signature}` as Hex]), false);
    assert.equal(await probe.read.verify([BigInt(a!.round), `0x${a!.signature.slice(0, 94)}` as Hex]), false);
    const flipped = a!.signature.slice(0, 40) + (a!.signature[40] === '0' ? '1' : '0') + a!.signature.slice(41);
    const ok = await probe.read.verify([BigInt(a!.round), `0x${flipped}` as Hex]).catch(() => false);
    assert.equal(ok, false);
  });

  it('returns false (does not revert) on flag-malformed signatures', async () => {
    const probe = await viem.deployContract('DrandVerifier');
    const [a] = fixture.rounds;
    const sig = Buffer.from(a!.signature, 'hex');
    const uncompressed = Buffer.from(sig);
    uncompressed[0] = uncompressed[0]! & 0x7f; // clear compression bit
    assert.equal(
      await probe.read.verify([BigInt(a!.round), `0x${uncompressed.toString('hex')}` as Hex]),
      false,
    );
    const infinity = Buffer.from(sig);
    infinity[0] = infinity[0]! | 0x40; // set infinity flag
    assert.equal(
      await probe.read.verify([BigInt(a!.round), `0x${infinity.toString('hex')}` as Hex]),
      false,
    );
  });
});
