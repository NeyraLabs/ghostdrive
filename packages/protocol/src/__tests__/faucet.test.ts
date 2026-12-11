import { describe, expect, it } from 'vitest';
import { Identity } from '../identity.js';
import { FAUCET_CHAIN_ID, faucetDomain, faucetRequestProblem, signFaucetRequest } from '../faucet.js';

const seed = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const WALLET = '0x00000000000000000000000000000000000000aa';
const OTHER = '0x00000000000000000000000000000000000000bb';

describe('the faucet request', () => {
  it('holds for its wallet, chain and time, signed by its Ghost ID', async () => {
    const anna = await Identity.fromSeed(seed(2));
    const t = 1_800_000_000_000;
    const r = await signFaucetRequest(anna, WALLET.toUpperCase().replace('0X', '0x'), t);
    expect(r.body.wallet).toBe(WALLET);
    expect(await faucetRequestProblem(r, WALLET, t + 1000)).toBeNull();
    expect(await faucetRequestProblem(r, OTHER, t)).toMatch(/another wallet/);
    expect(await faucetRequestProblem(r, WALLET, t + 11 * 60_000)).toMatch(/too old/);
    expect(await faucetRequestProblem(r, WALLET, t, 8453)).toMatch(/another chain/);
    // a request with the wallet swapped after signing
    expect(await faucetRequestProblem({ ...r, body: { ...r.body, wallet: OTHER } }, OTHER, t)).toMatch(/does not hold/);
    // someone else's Ghost ID put on Anna's signature
    const mallory = await Identity.fromSeed(seed(3));
    expect(await faucetRequestProblem({ ...r, signer: mallory.ghostId }, WALLET, t)).toMatch(/does not hold/);
    expect(await faucetRequestProblem({ kind: 'probe_report' }, WALLET, t)).toMatch(/not a faucet request/);
    expect(await faucetRequestProblem(null, WALLET, t)).toMatch(/not a faucet request/);
  });

  it('refuses to sign for a wallet the checker would reject', async () => {
    const anna = await Identity.fromSeed(seed(2));
    const t = 1_800_000_000_000;
    for (const wallet of ['garbage', '0x123', '', `0x${'g'.repeat(40)}`]) {
      await expect(signFaucetRequest(anna, wallet, t)).rejects.toThrow(/not a wallet address/);
    }
  });

  it('names Base Sepolia and the faucet in the typed-data domain', () => {
    expect(faucetDomain('0x0000000000000000000000000000000000000001')).toEqual({
      name: 'Ghostdrive Test DRIVE Faucet', version: '1', chainId: FAUCET_CHAIN_ID, verifyingContract: '0x0000000000000000000000000000000000000001',
    });
  });
});
