/**
 * The payment token as the chain reports it: decimals and symbol, read once per token and kept for the process. Pin
 * prices and deal amounts are in the token's base units (10^-decimals of a token), so a quote made for an 18-decimal
 * token and paid in a 6-decimal one asks 10^12 times too much: everything that turns dollars into base units, or base
 * units into a transaction, goes through here. dealAmountProblem is the last check before StorageEscrow.createDeal.
 */
import { formatTokenUnits } from '@ghostdrive/protocol';
import type { Address, PublicClient } from 'viem';

export interface TokenMeta { readonly decimals: number; readonly symbol: string }

/** What a chain client must answer to read a token (viem's PublicClient does). */
export type TokenReader = Pick<PublicClient, 'readContract'>;

const TOKEN_ABI = [
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
  { type: 'function', name: 'symbol', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
] as const;

const cache = new Map<string, Promise<TokenMeta>>();

/** decimals() and symbol() of `token`, cached per token address; a failed read is not cached. */
export function readTokenMeta(client: TokenReader, token: Address): Promise<TokenMeta> {
  const key = token.toLowerCase();
  let hit = cache.get(key);
  if (!hit) {
    hit = (async () => {
      const decimals = Number(await client.readContract({ address: token, abi: TOKEN_ABI, functionName: 'decimals' }));
      let symbol = 'tokens';
      try { symbol = String(await client.readContract({ address: token, abi: TOKEN_ABI, functionName: 'symbol' })) || symbol; } catch { /* symbol() is optional in ERC-20 */ }
      if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 36) throw new Error(`${token} reports ${decimals} decimals`);
      return { decimals, symbol };
    })();
    cache.set(key, hit);
    hit.catch(() => cache.delete(key));
  }
  return hit;
}

export const readTokenBalance = (client: TokenReader, token: Address, owner: Address): Promise<bigint> =>
  client.readContract({ address: token, abi: TOKEN_ABI, functionName: 'balanceOf', args: [owner] }) as Promise<bigint>;

/** Tests only: forget what was read. */
export const clearTokenMetaCache = (): void => cache.clear();

/**
 * Dollar prices of tokens whose value is fixed by design, by symbol: the test stablecoin, and the nominal testnet
 * DRIVE price quotes have always used. Any other token needs `ghostdrive owner setup --token-usd`.
 */
export const KNOWN_TOKEN_USD: Readonly<Record<string, number>> = { tUSDC: 1, USDC: 1, tDRIVE: 0.01 };

/** The token's dollar price: the owner's setting first, then a known symbol; null when nobody knows it. */
export function tokenUsdFor(meta: TokenMeta, ownerSetting?: number): number | null {
  if (ownerSetting !== undefined && Number.isFinite(ownerSetting) && ownerSetting > 0) return ownerSetting;
  return KNOWN_TOKEN_USD[meta.symbol] ?? null;
}

/** Decimals a set's price was computed in when it does not say (every set made before the field existed). */
export const LEGACY_PRICE_DECIMALS = 18;

/** The most one deal may escrow, in dollars, unless owner.json `maxDealUsd` says otherwise. */
export const DEFAULT_MAX_DEAL_USD = 100;

/**
 * Why a deal of `total` base units must not be opened, or null. Checked right before approve + createDeal:
 *   - the set was priced for a token with other decimals than the chain's (a 10^12 mistake, never a real price);
 *   - the wallet does not hold it (createDeal would revert after the approve's gas is spent);
 *   - it costs more than the owner's cap, when the token's dollar price is known.
 */
export function dealAmountProblem(o: {
  total: bigint; meta: TokenMeta; pricedDecimals?: number; balance: bigint; tokenUsd: number | null; maxDealUsd?: number;
}): string | null {
  const priced = o.pricedDecimals ?? LEGACY_PRICE_DECIMALS;
  const show = (u: bigint): string => `${formatTokenUnits(u, o.meta.decimals)} ${o.meta.symbol}`;
  if (priced !== o.meta.decimals) {
    return `this pin was priced for a ${priced}-decimal token but ${o.meta.symbol} has ${o.meta.decimals}: run \`ghostdrive pin\` on the file again to reprice it (nothing was paid)`;
  }
  if (o.total > o.balance) return `the deal needs ${show(o.total)} and the paying wallet holds ${show(o.balance)}`;
  const cap = o.maxDealUsd ?? DEFAULT_MAX_DEAL_USD;
  // A cap or a price that is not a usable number must refuse, not compare false against every amount
  // (NaN, zero or negative tokenUsd, or a NaN maxDealUsd from a hand-edited owner.json, would wave any deal through).
  if (Number.isNaN(cap)) return 'the per-deal dollar cap (owner.json maxDealUsd) is not a number; fix it before opening a deal (nothing was paid)';
  if (o.tokenUsd !== null && !(o.tokenUsd > 0)) return `the token's dollar price (${o.tokenUsd}) is not usable, so the $${cap} cap per deal cannot be checked; set it with \`ghostdrive owner setup --token-usd\` (nothing was paid)`;
  if (o.tokenUsd !== null) {
    const usd = (Number(o.total) / 10 ** o.meta.decimals) * o.tokenUsd;
    if (usd > cap) return `the deal would escrow ${show(o.total)} (≈ $${usd.toFixed(2)}), above the $${cap} cap per deal (owner.json maxDealUsd)`;
  }
  return null;
}
