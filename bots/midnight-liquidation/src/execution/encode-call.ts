import type { SwapPlan } from '@repo/swaps';
import type { Address, Hex } from 'viem';

import { MidnightAbi } from '@repo/contracts';
import { approvePair, stepCalls, sweepCalls } from '@repo/swaps';
import { ExecutorEncoder, executorAbi } from 'executooor-viem';
import { encodeAbiParameters, encodeFunctionData, zeroAddress } from 'viem';

import { CALLBACK_SUCCESS } from '../constants';
import { isBadDebtRealization } from '../sizing/plan';

// The Midnight `Market` struct passed to `liquidate`. The bot reads it onchain from the lens
// (`toMarket(id)`) and re-passes it verbatim.
export type CollateralParams = {
  token: Address;
  lltv: bigint;
  liquidationCursor: bigint;
  oracle: Address;
};
export type Market = {
  chainId: bigint;
  midnight: Address;
  loanToken: Address;
  collateralParams: readonly CollateralParams[];
  maturity: bigint;
  rcfThreshold: bigint;
  enterGate: Address;
  liquidatorGate: Address;
};

/**
 * Encodes the `Executor.exec_606BaXt(bytes[])` calldata for one liquidation against the **generic**
 * (handler-less) Executor singleton. The single 9-arg `Midnight.liquidate` runs with `receiver =
 * callback = the Executor`, so the seized collateral lands on the Executor and Midnight then calls
 * back into `onLiquidate`. The Executor has no `onLiquidate` Solidity — the sell path + repay
 * approval ride INSIDE `liquidate`'s `data` as the Executor's own callback queue (a `(bytes[] queue,
 * bytes returnData)` blob the `fallback` decodes, runs, and returns `returnData` RAW). The plan's
 * steps chain the seized collateral to the loan token — a plain collateral is one venue swap;
 * exotic collateral is unwrap step(s) then usually a venue swap; a loan-as-collateral slot has NO
 * steps, and the queue is then just the repay approval. Midnight checks that `bytes32` return equals
 * `CALLBACK_SUCCESS`, so the return blob is the raw magic value. Trailing {@link sweepCalls} drain the
 * market tokens plus every intermediate to the EOA — the full-drain invariant of the shared
 * permissionless singleton. Pure — no RPC.
 */
export function encodeLiquidationExec(params: {
  executor: Address;
  midnight: Address;
  market: Market;
  collateralIndex: number;
  seizedAssets: bigint;
  repaidUnits: bigint;
  borrower: Address;
  postMaturityMode: boolean;
  plan: SwapPlan | null;
  recipient: Address;
}): Hex {
  const collateral = params.market.collateralParams[params.collateralIndex];
  if (!collateral) {
    throw new Error(`collateralIndex ${params.collateralIndex} out of range for market`);
  }

  const { executor, midnight } = params;
  const collateralToken = collateral.token;
  const loanToken = params.market.loanToken;

  if (
    isBadDebtRealization({
      seizedAssets: params.seizedAssets,
      repaidUnits: params.repaidUnits,
    })
  ) {
    const liquidateData = encodeFunctionData({
      abi: MidnightAbi,
      functionName: 'liquidate',
      args: [
        params.market,
        BigInt(params.collateralIndex),
        0n,
        0n,
        params.borrower,
        params.postMaturityMode,
        params.recipient,
        zeroAddress,
        '0x',
      ],
    });

    return encodeFunctionData({
      abi: executorAbi,
      functionName: 'exec_606BaXt',
      args: [[ExecutorEncoder.buildCall(midnight, 0n, liquidateData)]],
    });
  }

  if (!params.plan) {
    throw new Error('a swap plan is required when liquidation repays or seizes assets');
  }

  const plan = params.plan;

  // Midnight transfers collateral before the callback. Convert it to fund repayment and approve
  // by balance, because `liquidate` derives whichever amount the plan does not pin. The balance is
  // drained after each transaction, leaving no funds against any residual allowance.
  const callbackQueue: Hex[] = [
    ...plan.steps.flatMap((step) => stepCalls(step, executor)),
    ...approvePair(loanToken, midnight, executor),
  ];

  // The Executor's bytes-returning fallback returns raw bytes. Pass the 32-byte
  // `CALLBACK_SUCCESS` directly; ABI-wrapping it would fail Midnight's callback check.
  const callbackData = encodeAbiParameters(
    [{ type: 'bytes[]' }, { type: 'bytes' }],
    [callbackQueue, CALLBACK_SUCCESS],
  );

  const liquidateData = encodeFunctionData({
    abi: MidnightAbi,
    functionName: 'liquidate',
    args: [
      params.market,
      BigInt(params.collateralIndex),
      params.seizedAssets,
      params.repaidUnits,
      params.borrower,
      params.postMaturityMode,
      executor, // receiver — seized collateral lands on the Executor pre-callback
      executor, // callback — Midnight calls Executor.onLiquidate → fallback runs the queue
      callbackData,
    ],
  });

  const calls: Hex[] = [
    // Authorize the callback only from the configured Midnight contract. `dataIndex` is head
    // word 8 of the vendored `onLiquidate` callback, not an index into `liquidate` calldata.
    ExecutorEncoder.buildCall(midnight, 0n, liquidateData, { sender: midnight, dataIndex: 8n }),
    // Trailing sweeps run AFTER liquidate returns (Midnight's end-of-call repay `transferFrom`
    // happens within `liquidate`) — see {@link sweepCalls} for the ordering and the same-token dedupe.
    ...sweepCalls({
      loanToken,
      collateralToken,
      steps: plan.steps,
      recipient: params.recipient,
      executor,
    }),
  ];

  return encodeFunctionData({ abi: executorAbi, functionName: 'exec_606BaXt', args: [calls] });
}
