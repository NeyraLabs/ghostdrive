/**
 * The governance proposal that turns on "one wallet, one voice, only with DRIVE" on the kernel board and funds the
 * testnet faucet from the DAO treasury, in one vote. A client can build the same calls;
 * test/VoiceStake.ts runs it through the real Governor and timelock.
 */
import { encodeFunctionData, keccak256, parseAbi, stringToHex, zeroAddress, type Address, type Hex } from 'viem';

export const VOICE_GATE_DESCRIPTION = '# One wallet, one voice, with DRIVE\n\nThe kernel board counts a voice only from a wallet that keeps DRIVE locked in VoiceStake. The treasury funds the testnet faucet so anyone can try it.';
export const FAUCET_REF = keccak256(stringToHex('testnet-faucet-1'));

const boardAbi = parseAbi(['function setParams(uint32 votingPeriod_, uint32 cooldown_, uint32 minVoices_, address gate)']);
const treasuryAbi = parseAbi(['function pay(address to, uint256 amount, bytes32 ref)']);

export interface VoiceGateCalls { readonly targets: Address[]; readonly values: bigint[]; readonly calldatas: Hex[]; readonly description: string }

export function voiceGateProposal(p: {
  board: Address; stake: Address; votingPeriod: number; cooldown: number; minVoices: number;
  treasury?: Address; faucet?: Address; faucetFund?: bigint;
}): VoiceGateCalls {
  // A zero board is a proposal that executes a call to nobody, and a zero stake sets the board's gate to
  // address(0) — the opposite of the description below; a zero treasury or faucet likewise pays nobody.
  // Refuse them instead of printing a proposal governance would waste a vote on.
  for (const [name, address] of [['board', p.board], ['stake', p.stake], ['treasury', p.treasury], ['faucet', p.faucet]] as const) {
    if (address !== undefined && address.toLowerCase() === zeroAddress) throw new Error(`voice gate proposal: ${name} must not be the zero address`);
  }
  const targets: Address[] = [p.board];
  const calldatas: Hex[] = [encodeFunctionData({ abi: boardAbi, functionName: 'setParams', args: [p.votingPeriod, p.cooldown, p.minVoices, p.stake] })];
  if (p.treasury && p.faucet && p.faucetFund) {
    targets.push(p.treasury);
    calldatas.push(encodeFunctionData({ abi: treasuryAbi, functionName: 'pay', args: [p.faucet, p.faucetFund, FAUCET_REF] }));
  }
  return { targets, values: targets.map(() => 0n), calldatas, description: VOICE_GATE_DESCRIPTION };
}

/** Suite v6: the board's voice gate moves to the v6 LockStaking (a voice = at least the node bond staked). The board
 *  answers to the v3 timelock, so this goes to the v3 Governor; no faucet payment (the v6 faucet is funded at genesis). */
export const BOARD_GATE_DESCRIPTION = '# One wallet, one voice, with staked DRIVE\n\nThe kernel board counts a voice only from a wallet that keeps at least the node bond staked in the v6 LockStaking.';

export function boardGateProposal(p: { board: Address; staking: Address; votingPeriod: number; cooldown: number; minVoices: number }): VoiceGateCalls {
  const calls = voiceGateProposal({ board: p.board, stake: p.staking, votingPeriod: p.votingPeriod, cooldown: p.cooldown, minVoices: p.minVoices });
  return { ...calls, description: BOARD_GATE_DESCRIPTION };
}
