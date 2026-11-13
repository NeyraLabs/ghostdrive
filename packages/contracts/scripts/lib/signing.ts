/**
 * EIP-712 messages the suite's contracts verify. One definition, used by the epoch runner, the deploy checks and
 * the tests, so a signer and a contract can never disagree about the layout.
 */
import type { Address, Hex } from 'viem';

export const MINING_ROOT_TYPES = {
  Root: [
    { name: 'epoch', type: 'uint64' },
    { name: 'root', type: 'bytes32' },
    { name: 'cumulativeTotal', type: 'uint256' },
    { name: 'proofHash', type: 'bytes32' },
    { name: 'prevEpoch', type: 'uint64' },
    { name: 'prevRoot', type: 'bytes32' },
    { name: 'validUntil', type: 'uint64' },
  ],
} as const;

export interface MiningRootMessage {
  epoch: bigint;
  root: Hex;
  cumulativeTotal: bigint;
  proofHash: Hex;
  prevEpoch: bigint;
  prevRoot: Hex;
  validUntil: bigint;
}

/** Typed data for MiningVault.propose; prevEpoch/prevRoot are the vault's current (final) root. */
export function miningRootTypedData(vault: Address, chainId: number, message: MiningRootMessage) {
  return {
    domain: { name: 'DRIVE MiningVault', version: '2', chainId, verifyingContract: vault },
    types: MINING_ROOT_TYPES,
    primaryType: 'Root' as const,
    message,
  };
}

export const ANCHOR_CHECKPOINT_TYPES = {
  Checkpoint: [
    { name: 'head', type: 'bytes32' },
    { name: 'count', type: 'uint64' },
    { name: 'baseHead', type: 'bytes32' },
    { name: 'baseCount', type: 'uint64' },
    { name: 'proofHash', type: 'bytes32' },
  ],
} as const;

/** Typed data for RegistryAnchor.publish. */
export function anchorTypedData(
  anchor: Address, chainId: number,
  message: { head: Hex; count: bigint; baseHead: Hex; baseCount: bigint; proofHash: Hex },
) {
  return {
    domain: { name: 'Ghostdrive RegistryAnchor', version: '2', chainId, verifyingContract: anchor },
    types: ANCHOR_CHECKPOINT_TYPES,
    primaryType: 'Checkpoint' as const,
    message,
  };
}

/** EIP-712 types of MiningVault.proposeAnchored: the Root plus the anchored registry head it was computed from. */
export const MINING_ANCHORED_ROOT_TYPES = {
  AnchoredRoot: [
    { name: 'epoch', type: 'uint64' },
    { name: 'root', type: 'bytes32' },
    { name: 'cumulativeTotal', type: 'uint256' },
    { name: 'proofHash', type: 'bytes32' },
    { name: 'registryHead', type: 'bytes32' },
    { name: 'prevEpoch', type: 'uint64' },
    { name: 'prevRoot', type: 'bytes32' },
    { name: 'validUntil', type: 'uint64' },
  ],
} as const;

export function miningAnchoredRootTypedData(vault: Address, chainId: number, message: MiningRootMessage & { registryHead: Hex }) {
  return {
    domain: { name: 'DRIVE MiningVault', version: '2', chainId, verifyingContract: vault },
    types: MINING_ANCHORED_ROOT_TYPES,
    primaryType: 'AnchoredRoot' as const,
    message,
  };
}

export const MINING_NOTE_CLAIM_TYPES = {
  NoteClaim: [
    { name: 'epoch', type: 'uint64' },
    { name: 'amount', type: 'uint256' },
    { name: 'recipient', type: 'address' },
  ],
} as const;

/** What a note's one-time key signs to spend the note (MiningVault.claimNote). */
export function miningNoteClaimTypedData(vault: Address, chainId: number, message: { epoch: bigint; amount: bigint; recipient: Address }) {
  return {
    domain: { name: 'DRIVE MiningVault', version: '2', chainId, verifyingContract: vault },
    types: MINING_NOTE_CLAIM_TYPES,
    primaryType: 'NoteClaim',
    message,
  } as const;
}
