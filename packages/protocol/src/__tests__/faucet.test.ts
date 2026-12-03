import { describe, expect, it } from 'vitest';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { Identity } from '../identity.js';
import { FAUCET_CHAIN_ID, FAUCET_CLAIM_TYPEHASH, FAUCET_EIP712_TYPES, faucetClaimMessage, faucetDomain, faucetRequestProblem, signFaucetRequest } from '../faucet.js';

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

  it('names the faucet in the typed-data domain, and no chain', () => {
    expect(faucetDomain('0x0000000000000000000000000000000000000001')).toEqual({
      name: 'Ghostdrive Test DRIVE Faucet', version: '1', verifyingContract: '0x0000000000000000000000000000000000000001',
    });
  });

  it('signs a claim that names its chain, as the deployed faucet verifies', () => {
    // the live faucet (DRIVE 369, chain 6290369) verifies Claim(address to,uint256 chain,uint256 nonce,uint256 deadline)
    // under a domain of name, version and verifyingContract only; a claim signed the old way (no chain field, chainId
    // in the domain) is refused on-chain, which is what issue #5 reported
    const typeString = `Claim(${FAUCET_EIP712_TYPES.Claim.map((f) => `${f.type} ${f.name}`).join(',')})`;
    expect(typeString).toBe('Claim(address to,uint256 chain,uint256 nonce,uint256 deadline)');
    const hash = Array.from(keccak_256(new TextEncoder().encode(typeString)), (x) => x.toString(16).padStart(2, '0')).join('');
    expect(FAUCET_CLAIM_TYPEHASH).toBe(`0x${hash}`);
    expect(faucetClaimMessage(WALLET.toUpperCase().replace('0X', '0x'), FAUCET_CHAIN_ID, 7n, 1_800_000_300n)).toEqual({
      to: WALLET, chain: 6290369n, nonce: 7n, deadline: 1_800_000_300n,
    });
  });
});
