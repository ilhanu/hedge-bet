// Transaction plumbing shared by the app and scripts: compute budget, v0 message, size check.
import { address, appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, getBase64EncodedWireTransaction,
  pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, type Instruction } from '@solana/kit';

const COMPUTE_BUDGET = address('ComputeBudget111111111111111111111111111111');
export const MAX_TX_BYTES = 1232;

export function computeBudget(units: number, microLamports = 0): Instruction[] {
  const limit = new Uint8Array(5); limit[0] = 2; new DataView(limit.buffer).setUint32(1, units, true);
  const out: Instruction[] = [{ programAddress: COMPUTE_BUDGET, accounts: [], data: limit }];
  if (microLamports > 0) {
    const price = new Uint8Array(9); price[0] = 3; new DataView(price.buffer).setBigUint64(1, BigInt(microLamports), true);
    out.push({ programAddress: COMPUTE_BUDGET, accounts: [], data: price });
  }
  return out;
}

export function buildMessage(payer: string, blockhash: { blockhash: string; lastValidBlockHeight: bigint }, ixs: Instruction[]) {
  return pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(address(payer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash as any, m), (m) => appendTransactionMessageInstructions(ixs, m));
}

/** Compile and return wire bytes (unsigned); throws if the transaction cannot fit in one packet. */
export function compile(payer: string, blockhash: { blockhash: string; lastValidBlockHeight: bigint }, ixs: Instruction[]) {
  const t = compileTransaction(buildMessage(payer, blockhash, ixs));
  const size = Buffer.from(getBase64EncodedWireTransaction(t), 'base64').length;
  if (size > MAX_TX_BYTES) throw new Error('transaction too large: ' + size + ' bytes');
  return { tx: t, size };
}
