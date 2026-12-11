import type { LiquidationPlan } from '../sizing/plan';

import { ORACLE_PRICE_SCALE } from '../constants';
import { mulDivDown } from '../sizing/math';

/**
 * The loan-token amount the swap is expected to produce, valued at the fresh oracle price the plan
 * was sized against (no DEX slippage).
 *
 * Reads the price off the PLAN, not the lens output: a position can activate several collateral slots
 * at different prices, so only the plan knows which one it chose to seize.
 *
 * Every plan that sells is seize-exact (`plan.seizedAssets` is pinned, `repaidUnits = 0`), and the
 * contract transfers exactly `seizedAssets` to the Executor before the callback — so the seized
 * collateral the swap acts on is exactly `plan.impliedSeizedAssets`, with no sell-side drift on any
 * venue. A repay-exact plan sells nothing, and its `impliedSeizedAssets` is a floor on its seize.
 * The Midnight oracle price converts collateral → loan units directly (`loan = collateral * price /
 * ORACLE_PRICE_SCALE`), so no USD/decimals round-trip is needed — the result is already in the loan
 * token's native units. This is the venue-agnostic reference output: a Uniswap min-out is derived
 * from it, and an aggregator's quoted output is checked against it.
 */
export function expectedLoanOut(
  plan: Pick<LiquidationPlan, 'impliedSeizedAssets' | 'oraclePrice'>,
): bigint {
  return mulDivDown(plan.impliedSeizedAssets, plan.oraclePrice, ORACLE_PRICE_SCALE);
}
