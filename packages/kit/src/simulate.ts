import type { Address, Client, Hex } from 'viem';

import { tryCatch } from '@repo/utils';
import { call } from 'viem/actions';

import { isCallRevert } from './revert.utils';

export type SimulateResult = {
  /**
   * `ok` — the call succeeds from this EOA, safe to broadcast. `revert` — the EVM reverted it, do not
   * send. Callers gate on `ok` only; the domain meaning of a revert belongs at the call site.
   */
  status: 'ok' | 'revert';
  reason?: string;
};

/**
 * Simulates one transaction as an `eth_call` from `eoa`, byte-for-byte what would be broadcast
 * (`value` included — defaulting to 0n keeps the sim and the send in lockstep). An error
 * {@link isCallRevert} reads as an execution revert is reported as `{ status: 'revert', reason }`;
 * what a revert *means* is the caller's domain knowledge. Any other error, such as a transport
 * timeout, is rethrown. No signer; never sends.
 */
export const simulateCall = async (
  client: Client,
  params: { eoa: Address; to: Address; data: Hex; value?: bigint },
): Promise<SimulateResult> => {
  const { error } = await tryCatch(
    call(client, {
      account: params.eoa,
      to: params.to,
      data: params.data,
      value: params.value ?? 0n,
    }),
  );
  if (!error) return { status: 'ok' };
  if (!isCallRevert(error)) throw error;
  return { status: 'revert', reason: error.shortMessage };
};

/**
 * Simulates the liquidation's `Executor.exec_606BaXt(...)` calldata as an `eth_call` from the
 * liquidator EOA, with the target and value that get broadcast, and reports whether it reverted.
 * Any revert — not-liquidatable, swap slippage, repay shortfall — means do not broadcast; each
 * liquidator's `prepare` gates on `ok` only. No signer; never sends.
 *
 * A success does not show the Executor ends empty. For a liquidation that moves assets, each
 * liquidator's `encodeLiquidationExec` appends sweeps of the Executor's whole balance of the loan
 * token, the seized collateral and every intermediate to the EOA, and
 * `executorLiquidationValidator` refuses calldata that leaves the loan token, the collateral or a
 * token the callback approves unswept. A Midnight bad-debt write-off moves nothing and has no
 * sweeps. The bots' anvil fork suites assert the zero balance for the standard ERC-20s they use.
 */
export const simulateLiquidationExec = (
  client: Client,
  params: { executooor: Address; eoa: Address; data: Hex; value?: bigint },
): Promise<SimulateResult> =>
  simulateCall(client, {
    eoa: params.eoa,
    to: params.executooor,
    data: params.data,
    value: params.value,
  });
