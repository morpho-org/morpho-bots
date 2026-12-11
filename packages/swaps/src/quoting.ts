import type { Address } from 'viem';

import { assertNever, tryCatch } from '@repo/utils';
import { isAddressEqual } from 'viem';

import type { SwapConfigEntry } from './config';
import type { RateLimitedClient } from './http-client';
import type {
  PriceParameters,
  PriceQuote,
  QuoteFailureReason,
  QuoteOutcome,
  QuoteParameters,
  Swap,
  SwapPlan,
  SwapStep,
  Venue,
} from './types';
import type { Unwrapper, UnwrapResolution } from './unwrappers/resolve';
import type { VenueCostEstimate, VenuePair } from './venue-selector';

import { BPS, VENUE_MAX_SLIPPAGE_BPS } from './constants';
import { routeCostBps } from './cost-bps.utils';
import { QuoteError } from './errors';
import { probeFailureCode, quoteFailureReason } from './failure.utils';
import { resolveUnwraps } from './unwrappers/resolve';
import { curveIsTrusted, MAX_COST_LEVEL_AGE_MS } from './venue-selector';
import { priceLifi, quoteLifi } from './venues/lifi';
import { priceLiquidSwap, quoteLiquidSwap } from './venues/liquidswap';
import { priceOneInch, quoteOneInch } from './venues/oneinch';
import { priceRialto, quoteRialto } from './venues/rialto';
import { quoteUniswapV3 } from './venues/uniswap-v3';
import { priceZerox, quoteZerox } from './venues/zerox';

// Dispatches one firm quote to the configured venue's adapter. Uniswap is local; aggregators hit the
// API. `async` so a SYNCHRONOUS throw from the local Uniswap arm (e.g. calldata encoding) becomes a
// rejection caught by the caller's tryCatch — not an escape that aborts the whole tick.
export async function quoteByVenue(
  client: RateLimitedClient,
  entry: SwapConfigEntry,
  params: QuoteParameters,
): Promise<Swap> {
  switch (entry.venue) {
    case 'uniswap-v3':
      return quoteUniswapV3(entry, params);
    case '0x':
      return quoteZerox(client, entry, params);
    case '1inch':
      return quoteOneInch(client, entry, params);
    case 'lifi':
      return quoteLifi(client, entry, params);
    case 'liquidswap':
      return quoteLiquidSwap(client, entry, params);
    case 'rialto':
      return quoteRialto(client, entry, params);
    default:
      return assertNever(entry);
  }
}

// Dispatches one indicative price probe to a venue. Only the aggregators support it; Uniswap has no
// offchain quote (its adapter merely echoes the oracle), so it is never a probe/multi-venue candidate.
export async function priceByVenue(
  client: RateLimitedClient,
  args: { venue: Venue; baseUrls: Partial<Record<Venue, string>>; params: PriceParameters },
): Promise<PriceQuote> {
  const { venue, baseUrls, params } = args;
  switch (venue) {
    case '0x':
      return priceZerox(client, { baseUrl: baseUrls['0x'] }, params);
    case '1inch':
      return priceOneInch(client, { baseUrl: baseUrls['1inch'] }, params);
    case 'lifi':
      return priceLifi(client, { baseUrl: baseUrls.lifi }, params);
    case 'liquidswap':
      return priceLiquidSwap(client, { baseUrl: baseUrls.liquidswap }, params);
    case 'rialto':
      return priceRialto(client, { baseUrl: baseUrls.rialto }, params);
    case 'uniswap-v3':
      throw new QuoteError('api_error', 'uniswap-v3 does not support indicative probing');
    default:
      return assertNever(venue);
  }
}

/**
 * Free, oracle-based route-quality check (no extra API call): a venue's quoted output must be within
 * `maxBps` of the oracle's no-slippage reference. The venue's own min-out is still the onchain bound;
 * this is a pre-broadcast guard against a bad route.
 */
export function passesRouteQuality(args: {
  expected: bigint;
  reference: bigint;
  maxBps: number;
}): boolean {
  const floor = (args.reference * (BPS - BigInt(args.maxBps))) / BPS;
  return args.expected >= floor;
}

/**
 * The slippage percentage (bps) that puts a venue's min-out at `floor`, given that the venue applies
 * the percentage to `denominator`.
 *
 * Which denominator is correct depends on the venue: Uniswap applies the percentage to the oracle
 * reference we hand it, while the aggregators apply it to their own quoted output. Passing the wrong
 * one silently lands the floor below break-even — see the second pass in `firmQuoteVenue`.
 */
/**
 * Whether a quote's ENCODED min-out is known to sit at or above `floor`. A `'derived'` min-out never
 * qualifies, however large it looks: it is our reconstruction, so checking it against the floor checks
 * our arithmetic against itself (see {@link Swap.minOutSource}).
 */
export const clearsFloor = (swap: Swap, floor: bigint): boolean =>
  swap.minOutSource === 'venue' && swap.amountOutMinimum >= floor;

const slippageForFloor = (floor: bigint, denominator: bigint): number =>
  denominator <= 0n || floor >= denominator
    ? 0
    : Number(((denominator - floor) * BPS) / denominator);

/**
 * One liquidatable position's swap request, already projected out of the protocol's lens shape by
 * the calling bot (which knows how its markets address collateral).
 */
export type QuoteRequest = {
  /** The seized collateral token to sell. */
  collateralToken: Address;
  /** The loan token to buy (for the repay). */
  loanToken: Address;
  /** Exactly the collateral the Executor will hold (seize-exact) — the amount the swap sells. */
  amountIn: bigint;
  /** Oracle-priced expected output (no DEX slippage) — the route-quality reference. */
  referenceAmountOut: bigint;
  /**
   * Break-even output: the loan-token amount the protocol will pull to settle the repay. The
   * min-out floor is derived from it.
   *
   * A liquidation's entire margin is the protocol's liquidation incentive, so break-even — not a
   * percentage — is the economically correct floor. A fixed allowance is wrong in both directions and
   * crosses over as the incentive changes: below break-even it lets a shortfall through to fail at the
   * repay instead (surfacing as a misleading allowance error), and above break-even it makes the
   * router reject fills that would have settled profitably. Deriving the allowance from break-even is
   * right at every point, and cannot be tuned wrong.
   *
   */
  minAcceptableAmountOut: bigint;
  /** The position's correlation id — threaded into log events only, never parsed. */
  id?: string;
  /**
   * Which of the position's candidates this request is for, when a protocol yields several from one
   * {@link QuoteRequest.id} (Midnight's `(collateral slot, mode)` alternatives). Spread verbatim onto
   * this package's log events, under the same never-parsed contract as `id`: without it two candidates
   * of one position emit rows a query cannot tell apart. Fields must be named exactly as the calling
   * bot names them on its own events, since a join spanning both must not normalize — and must avoid
   * the names those events already use (`venue`, `collateral`, `loan`, `reason`, `expected`, `oracle`,
   * `floor`, `order`, `path`, `amountIn`, `amountOutMinimum`, `minOutSource`), each of which
   * wins the spread and would drop the discriminator from the row.
   */
  candidate?: Readonly<Record<string, boolean | number | string>>;
  /**
   * Once it aborts, the quote's own firm-quote and unwrap requests in flight are cancelled and the
   * quote fails as `timeout` at its next step, never returning a plan. Shared caches (the probe
   * refresh, Pendle's markets list) still fill, since later quotes read them.
   */
  signal?: AbortSignal;
};

/**
 * The correlation fields every event {@link composeMultiVenueQuoting} emits carries — and every hop it
 * drives through {@link Unwrapper.resolve} — being the position's join key plus whatever discriminates
 * the candidate within it. `id` is spread LAST of the two so a stray `candidate.id` cannot shadow the
 * join key, and each event's own fields are spread after this so neither can shadow them.
 */
const correlationOf = (request: QuoteRequest) => ({ ...request.candidate, id: request.id });

// Normalizes a venue adapter's Swap into the plan's final step: the spender becomes the step's
// approval target and the venue-agnostic call fields carry over verbatim.
function toStep(swap: Swap, tokenIn: Address, tokenOut: Address): SwapStep {
  return {
    tokenIn,
    tokenOut,
    target: swap.target,
    value: swap.value,
    callData: swap.callData,
    amountIn: swap.amountIn,
    approvalSpender: swap.spender,
  };
}

/**
 * The outcome of firm-quoting ONE venue. Returned structured (not logged) so the composer owns its
 * own logging + branching (`quote.failed`/`quote.route_quality_failed` fall through to the next
 * venue; `select.ok` short-circuits).
 */
type FirmQuoteOutcome =
  | { kind: 'swap'; swap: Swap; plan: SwapPlan }
  | { kind: 'quote_failed'; reason: QuoteFailureReason }
  | { kind: 'bad_route'; swap: Swap }
  | { kind: 'floor_unmet'; swap: Swap; floor: bigint };

/**
 * How far below its interpolated estimate the curve's prediction of a venue's own output is taken,
 * in bps. Absorbs the probe-versus-firm-quote gap (a probe has no taker and asks for no slippage)
 * plus the price drift a cached rate carries.
 *
 * **This governs the SIZE of the margin.** Its direction is
 * {@link predictedVenueOut}'s subject and is not in question here. The two ways the size can be wrong
 * are not symmetric, and that asymmetry is what sets the value:
 *
 * - **A margin too SMALL** leaves the prediction at or above the venue's real quote, so the encoded
 *   floor lands BELOW break-even, {@link clearsFloor} refuses it and the second pass runs. Cost: one
 *   extra HTTP call, and the floor still ends up exactly on break-even.
 * - **A margin too LARGE** pushes the prediction well under the real quote, so the encoded floor
 *   lands ABOVE break-even and a fill the repay would have covered reverts at send instead. On the
 *   2026-08-28 maturity a min-out shortfall already rejected 153 of 167 simulated sends, and the whole
 *   post-maturity incentive is only ~20 bps.
 *
 * So the value is deliberately biased toward the cheap failure, and
 * {@link MAX_FLOOR_OVERSHOOT_BPS} bounds the expensive one independently — the margin's size only
 * decides how often the second pass is spent, never how far above break-even a floor may be encoded.
 * Provisional at this value: `curveCostBps` beside `firmQuoteCostBps` on `select.ok` measures the real
 * probe-versus-firm gap, and that is what should set it.
 */
const CURVE_PREDICTION_MARGIN_BPS = 10n;

/**
 * How far above break-even a first-pass encoded min-out may sit before the second pass is spent to
 * put it back, in bps of {@link QuoteRequest.minAcceptableAmountOut}.
 *
 * The bound exists because the overshoot an accurate curve produces and the overshoot a PESSIMISTIC
 * one produces are different quantities. An aggregator encodes `quote · floor / denominator`, so the
 * overshoot factor is `realQuote / prediction` — bounded by {@link CURVE_PREDICTION_MARGIN_BPS} only
 * when the curve is right, and otherwise unbounded in how pessimistic the curve is. A curve just 0.5%
 * low already encodes a floor ~62 bps above break-even, three times the entire post-maturity
 * incentive: every fill in that band reverts at send even though the repay would have covered it,
 * which is the failure this whole path exists to reduce. {@link clearsFloor} cannot catch it — it is a
 * one-sided check.
 *
 * Set at twice `CURVE_PREDICTION_MARGIN_BPS`: an accurate curve's overshoot IS the margin, so this
 * leaves it room for rounding and mild pessimism while capping the give-away at the same order as the
 * margin deliberately spent, rather than at a multiple of the whole prize. Exceeding it costs one
 * extra HTTP call and lands the floor on break-even — the same trade the too-small direction makes.
 */
const MAX_FLOOR_OVERSHOOT_BPS = 2n * CURVE_PREDICTION_MARGIN_BPS;

/**
 * A curve estimate turned into a first-pass min-out denominator, or `undefined` when the curve has
 * nothing trustworthy to say (an unranked venue, an estimate clamped off the probed ladder, or one
 * older than {@link MAX_COST_LEVEL_AGE_MS}).
 *
 * **This block's subject is the DIRECTION of the bias relative to the venue's real quote**, which is
 * what makes the prediction safe to encode against; how far down it is taken is
 * {@link CURVE_PREDICTION_MARGIN_BPS}'s subject. An aggregator encodes `quote · floor / denominator`,
 * so a denominator UNDER the venue's real quote lands the encoded floor at or above break-even —
 * safe, and it clears {@link clearsFloor} on the first call — while a denominator OVER the real quote
 * lands the floor below break-even, where the postcondition refuses the quote and the second pass
 * re-derives against the real output. Being under is therefore the direction to be wrong in; how far
 * under is bounded on the other side by {@link MAX_FLOOR_OVERSHOOT_BPS}. Capped at the oracle
 * reference for the reason a scored cost is floored at zero: a venue quoting above the oracle is a
 * stale oracle, not a better route.
 */
const predictedVenueOut = (
  estimate: VenueCostEstimate | undefined,
  referenceAmountOut: bigint,
): bigint | undefined => {
  if (!estimate || estimate.clamped || estimate.estimatedOut <= 0n) return undefined;
  if (estimate.ageMs > MAX_COST_LEVEL_AGE_MS) return undefined;
  const capped =
    estimate.estimatedOut < referenceAmountOut ? estimate.estimatedOut : referenceAmountOut;
  return (capped * (BPS - CURVE_PREDICTION_MARGIN_BPS)) / BPS;
};

// One quote's view of the client: each request carries its signal, and `calls` counts actual
// requests off the client's counter delta, so retries count and failures before HTTP don't. A
// fake without a counter counts `getJson` calls. The delta assumes no concurrent quotes.
const quoteClient = (client: RateLimitedClient, signal: AbortSignal | undefined) => {
  const requests = client.requests;
  const start = requests?.() ?? 0;
  let calls = 0;
  const counted: RateLimitedClient = {
    ...client,
    getJson: <T>(args: Parameters<RateLimitedClient['getJson']>[0]) => {
      calls += 1;
      return client.getJson<T>({ ...args, signal });
    },
  };
  return { counted, calls: () => (requests ? requests() - start : calls) };
};

// How far a venue-encoded min-out sits ABOVE the break-even floor, in bps of that floor; `0n` when it
// is at or below it, or when there is no floor to measure against.
const floorOvershootBps = (amountOutMinimum: bigint, floor: bigint): bigint =>
  floor <= 0n || amountOutMinimum <= floor ? 0n : ((amountOutMinimum - floor) * BPS) / floor;

/**
 * Whether to spend a second firm quote, re-derived against the venue's own quoted output.
 *
 * Both directions of a missed denominator are worth one call, and they are not the same failure. Too
 * high and the encoded floor sits UNDER break-even, where {@link clearsFloor} refuses the quote
 * outright — the venue is unusable without the second pass. Too low and the floor sits above
 * break-even: usable, but every fill in the overshoot band reverts at send although the repay would
 * have covered it, so past {@link MAX_FLOOR_OVERSHOOT_BPS} the call buys back real fills rather than
 * merely a usable quote.
 *
 * A `derived` minimum is exempt in both directions: it is our own reconstruction, so it can neither be
 * checked against the floor nor improved by re-asking (see {@link Swap.minOutSource}).
 */
const needsSecondPass = (swap: Swap, floor: bigint): boolean => {
  if (swap.minOutSource !== 'venue' || swap.expectedAmountOut <= 0n) return false;
  if (!clearsFloor(swap, floor)) return true;
  return floorOvershootBps(swap.amountOutMinimum, floor) > MAX_FLOOR_OVERSHOOT_BPS;
};

// Resolve the venue entry within the caught thunk so a synchronous adapter error becomes
// a quote failure instead of aborting the run.
async function firmQuoteVenue(args: {
  httpClient: RateLimitedClient;
  chainId: number;
  executor: Address;
  venueEntry: () => SwapConfigEntry;
  tokenIn: Address;
  amountIn: bigint;
  steps: SwapStep[];
  decimalsOf: (token: Address) => Promise<number>;
  request: QuoteRequest;
  maxRouteImpactBps: number;
  /** The venue's slippage cap. Clamping to it only raises the encoded floor, never below break-even. */
  maxSlippageBps?: number;
  /**
   * Predicted venue output for the first pass's min-out denominator (see {@link predictedVenueOut}).
   * Absent falls back to the oracle reference, which a real route always undershoots — so the second
   * pass then runs for every aggregator.
   */
  predictedAmountOut?: bigint;
}): Promise<FirmQuoteOutcome> {
  const { httpClient, chainId, executor, venueEntry } = args;
  const { tokenIn, amountIn, steps, decimalsOf, request, maxRouteImpactBps } = args;
  const { loanToken, referenceAmountOut, minAcceptableAmountOut } = request;

  // Slippage cannot express a floor above its denominator, which rounding can cause at
  // `lif == WAD`. Clamp only the venue request, never `minAcceptableAmountOut`.
  const askableFloor =
    minAcceptableAmountOut > referenceAmountOut ? referenceAmountOut : minAcceptableAmountOut;

  const paramsFor = (denominator: bigint): QuoteParameters => ({
    chainId,
    tokenIn,
    tokenOut: loanToken,
    // Seize-exact when no unwraps ran: the contract transfers exactly `amountIn` to the Executor
    // before the callback. After unwraps it is the chain's worst-case output — a fixed-amount
    // venue can only leave skimmable surplus, never revert on shortfall.
    amountIn,
    slippageBps: Math.min(
      slippageForFloor(askableFloor, denominator),
      args.maxSlippageBps ?? Number(BPS),
    ),
    minAcceptableAmountOut,
    executor,
    referenceAmountOut,
    tokenInDecimals: () => decimalsOf(tokenIn),
  });

  const quote = async (params: QuoteParameters) =>
    tryCatch((async () => quoteByVenue(httpClient, venueEntry(), params))());

  const firstParams = paramsFor(args.predictedAmountOut ?? referenceAmountOut);
  const first = await quote(firstParams);
  if (first.error || !first.data)
    return { kind: 'quote_failed', reason: quoteFailureReason(first.error) };

  // Aggregators apply slippage to their quote, not the oracle reference. A prediction can miss
  // in either direction; re-derive against actual output. Uniswap applies slippage to the
  // reference itself and doesn't need that pass.
  let swap = first.data;
  const usable = clearsFloor(swap, minAcceptableAmountOut);
  const retry = paramsFor(swap.expectedAmountOut);
  // A usable quote whose passes the venue's cap clamped alike would only resend the first request,
  // which cannot lower its floor.
  const futileRetry =
    usable &&
    firstParams.slippageBps === args.maxSlippageBps &&
    retry.slippageBps === args.maxSlippageBps;
  if (needsSecondPass(swap, minAcceptableAmountOut) && !futileRetry) {
    // Keep a usable first quote if the second fails or misses the floor. With no usable fallback,
    // a failed second request is a transport error, not a floor miss that can stop venue fallback.
    const second = await quote(retry);
    if (second.data && (!usable || clearsFloor(second.data, minAcceptableAmountOut))) {
      swap = second.data;
    } else if (!usable) {
      return { kind: 'quote_failed', reason: quoteFailureReason(second.error) };
    }
  }

  // Only the retained quote's encoded floor proves that it covers repayment.
  if (!clearsFloor(swap, minAcceptableAmountOut)) {
    return { kind: 'floor_unmet', swap, floor: minAcceptableAmountOut };
  }

  // The reference stays the FULL-PATH oracle value (collateral → loan): the unwrap chain threads its
  // worst-case amounts into `amountIn`, so the venue's quoted output is directly comparable.
  if (
    !passesRouteQuality({
      expected: swap.expectedAmountOut,
      reference: referenceAmountOut,
      maxBps: maxRouteImpactBps,
    })
  ) {
    return { kind: 'bad_route', swap };
  }

  return {
    kind: 'swap',
    swap,
    plan: {
      steps: [...steps, toStep(swap, tokenIn, loanToken)],
      expectedAmountOut: swap.expectedAmountOut,
      amountOutMinimum: swap.amountOutMinimum,
    },
  };
}

/**
 * Runs the pre-swap unwrap chain for a request, mapping an unwrapper error or the caller's abort
 * onto the shared `failed` outcome. Returns the resolution (possibly empty — plain collateral) or
 * the outcome to short-circuit with.
 */
async function tryResolveUnwraps(
  unwrappers: readonly Unwrapper[],
  request: QuoteRequest,
  { executor, logger }: { executor: Address; logger: QuoteLogger },
): Promise<{ resolution: UnwrapResolution } | { outcome: QuoteOutcome }> {
  const { data: resolution, error } = await tryCatch(
    resolveUnwraps(unwrappers, {
      token: request.collateralToken,
      amountIn: request.amountIn,
      executor,
      stopToken: request.loanToken,
      correlation: correlationOf(request),
      signal: request.signal,
    }),
  );
  if (request.signal?.aborted) return { outcome: { kind: 'failed', reason: 'timeout' } };
  if (error || !resolution) {
    const reason = quoteFailureReason(error);
    logger.warn('unwrap.failed', {
      ...correlationOf(request),
      collateral: request.collateralToken,
      reason,
    });
    return { outcome: { kind: 'failed', reason } };
  }
  if (resolution.steps.length > 0) {
    logger.info('unwrap.resolved', {
      ...correlationOf(request),
      collateral: request.collateralToken,
      path: [...resolution.steps.map((step) => step.tokenIn), resolution.token],
      amountIn: resolution.amountIn,
    });
  }
  return { resolution };
}

/**
 * Which swap-free shape a resolution is, for the `venue` field of {@link swapFreePlan}'s log events.
 * Reported so an operator can tell a Midnight loan-as-collateral liquidation (`'no-swap'`, no steps,
 * no venue was ever needed) from a PT-USDC-style unwrap chain that happened to land on the loan token
 * (`'unwrap-only'`, steps that each encode their own min-out). They fail for different reasons and
 * `'unwrap-only'` is load-bearing in existing dashboard queries, so neither name may absorb the other.
 */
const swapFreePath = (resolution: UnwrapResolution): 'no-swap' | 'unwrap-only' =>
  resolution.steps.length === 0 ? 'no-swap' : 'unwrap-only';

/**
 * The sell path already ends in the loan token — nothing left to sell, so the plan needs no venue.
 * Two shapes reach here, distinguished only by {@link swapFreePath}: an unwrap chain that landed on
 * the loan token (PT-USDC collateral in a USDC market), and a collateral token that IS the loan token
 * (Midnight's loan-as-collateral slots), whose plan has no steps at all.
 *
 * Still oracle-checked and floor-checked: `resolution.amountIn` is the chain's threaded
 * worst-case output — an onchain bound, not an estimate — and stands in for a venue's quoted output.
 * With zero steps it is exactly `request.amountIn`, so both checks reduce to statements about the
 * oracle: route quality passes unless the oracle prices the collateral more than `maxRouteImpactBps`
 * ABOVE 1:1 — {@link passesRouteQuality} is a floor, not a band, so an underpricing oracle passes at
 * any margin — and the floor passes iff the seize covers its own break-even repay (it does, by
 * construction, for `lif >= WAD`).
 */
const swapFreePlan = (args: {
  resolution: UnwrapResolution;
  request: QuoteRequest;
  maxRouteImpactBps: number;
  logger: QuoteLogger;
}): QuoteOutcome => {
  const { resolution, request, maxRouteImpactBps, logger } = args;
  const path = swapFreePath(resolution);
  if (
    !passesRouteQuality({
      expected: resolution.amountIn,
      reference: request.referenceAmountOut,
      maxBps: maxRouteImpactBps,
    })
  ) {
    logger.warn('unwrap.bad_route', {
      ...correlationOf(request),
      venue: path,
      collateral: request.collateralToken,
      expected: resolution.amountIn,
      oracle: request.referenceAmountOut,
    });
    return { kind: 'failed', reason: 'bad_route' };
  }
  // Use the unwrap chain's worst-case encoded output, not estimated route quality.
  // A chain can clear `maxRouteImpactBps` and still fail to cover repayment.
  if (resolution.amountIn < request.minAcceptableAmountOut) {
    logger.info('quote.floor_unmet', {
      ...correlationOf(request),
      venue: path,
      collateral: request.collateralToken,
      expected: resolution.amountIn,
      amountOutMinimum: resolution.amountIn,
      minOutSource: 'venue',
      floor: request.minAcceptableAmountOut,
    });
    return { kind: 'failed', reason: 'floor_unmet' };
  }
  logger.info('quote.ok', {
    ...correlationOf(request),
    venue: path,
    collateral: request.collateralToken,
    expected: resolution.amountIn,
    oracle: request.referenceAmountOut,
    amountOutMinimum: resolution.amountIn,
  });
  return {
    kind: 'swap',
    plan: {
      steps: resolution.steps,
      expectedAmountOut: resolution.amountIn,
      amountOutMinimum: resolution.amountIn,
    },
  };
};

/**
 * Minimal structural logger the quoting layer needs (`info`/`warn` only). Any richer logger — e.g. a
 * bot's JSON-line `Logger` — satisfies it; kept structural so this package depends on no runtime.
 */
export type QuoteLogger = {
  info: (event: string, fields?: Record<string, unknown>) => void;
  warn: (event: string, fields?: Record<string, unknown>) => void;
};

/**
 * Builds the `quoteFor` a liquidation bot's tick consumes (behind a thin per-protocol adapter that
 * projects its lens output into a {@link QuoteRequest}), for bots that discover collateral at
 * runtime and rank venues by a cached probe (see {@link createVenueSelector}). For each
 * liquidatable position it first runs the pre-swap unwrap chain, then refreshes + takes the
 * selector's best-first venue order for the POST-unwrap pair (falling back to the deterministic
 * enabled order for venues the probe couldn't rank), fetches ONE firm quote from the top venue, and
 * checks it against the oracle reference. A curve that ranked every enabled venue on unclamped
 * rungs already names the winner, so the walk stops there; every other curve state (cold, incomplete,
 * clamped) fails open to the coverage-first fall-through through the whole enabled set. A firm quote
 * is requested only AFTER the venue is chosen, never fanned out across venues at once, and its real
 * cost is reported as {@link QuoteOutcome.firmCalls}. Quotes are made ONLY for liquidatable positions,
 * so API + probe usage is bounded by the (small) liquidatable set, never the full candidate universe.
 *
 * No enabled venues → `no_config`, preserving the caller's no-swap posture; `swapFreeWithoutVenues`
 * carves out the one exception, a resolution needing neither a venue nor a call.
 */
export function composeMultiVenueQuoting(deps: {
  httpClient: RateLimitedClient;
  chainId: number;
  executor: Address;
  /** Enabled venues, in deterministic default order (used when a pair has no cached probe yet). */
  venues: readonly Venue[];
  /** Optional per-venue API host overrides. */
  baseUrls: Partial<Record<Venue, string>>;
  maxRouteImpactBps: number;
  /** Pre-swap converters, tried in order each hop. Pass `[]` for venue-only quoting. */
  unwrappers: readonly Unwrapper[];
  /**
   * Whether a venue-less deployment may still act on a plan needing no venue AND NO CALLS — the
   * unwrap chain is resolved first, since it is what decides whether a venue is needed at all, but
   * only a zero-step resolution is then acted on. Only for callers whose protocol has such a mode
   * (Midnight's loan-as-collateral slots under `ALLOW_BAD_DEBT_ONLY`).
   *
   * Defaults to `false`, which is what keeps a deliberately unarmed deployment unarmed: it refuses
   * before any unwrap RPC, so it can neither broadcast nor arm backoff off a transient read failure.
   */
  swapFreeWithoutVenues?: boolean;
  /**
   * Probe-cache refresh for the (post-unwrap) pair — runs here, after unwrap resolution, so the
   * probes price the tradable underlying. Failures are non-fatal (cold-default venue order).
   */
  refresh: (pair: VenuePair) => Promise<void>;
  /**
   * Best-first venues (with interpolated outputs and per-venue costs against `referenceAmountOut`)
   * for a pair+size, from the probe cache; `[]` if cold. Satisfied by `VenueSelector.select`.
   */
  select: (
    pair: VenuePair,
    amountIn: bigint,
    referenceAmountOut?: bigint,
  ) => readonly VenueCostEstimate[];
  /**
   * Decimals of the post-unwrap token, which is what a venue sells. Read only when a
   * decimal-denominated venue quotes. Satisfied by `VenueSelector.decimalsOf`.
   */
  decimalsOf: (token: Address) => Promise<number>;
  logger: QuoteLogger;
}): { quoteFor: (request: QuoteRequest) => Promise<QuoteOutcome> } {
  const {
    httpClient,
    chainId,
    executor,
    venues,
    baseUrls,
    maxRouteImpactBps,
    unwrappers,
    swapFreeWithoutVenues = false,
    refresh,
    select,
    decimalsOf,
    logger,
  } = deps;

  function entryFor(venue: Venue): SwapConfigEntry {
    switch (venue) {
      case '0x':
        return { venue: '0x', baseUrl: baseUrls['0x'] };
      case '1inch':
        return { venue: '1inch', baseUrl: baseUrls['1inch'] };
      case 'lifi':
        return { venue: 'lifi', baseUrl: baseUrls.lifi };
      case 'liquidswap':
        return { venue: 'liquidswap', baseUrl: baseUrls.liquidswap };
      case 'rialto':
        return { venue: 'rialto', baseUrl: baseUrls.rialto };
      case 'uniswap-v3':
        throw new QuoteError('api_error', 'uniswap-v3 is not a multi-venue candidate');
      default:
        return assertNever(venue);
    }
  }

  // Start isolated probes for the post-unwrap pair without awaiting a sweep. Rank from the
  // cache and append unranked venues in config order. Trust the ordering only when every
  // enabled venue was ranked on unclamped rungs; otherwise keep full fallback.
  const venuePlanFor = (args: {
    pair: VenuePair;
    amountIn: bigint;
    referenceAmountOut: bigint;
    /** {@link correlationOf}'s output for the request being quoted. */
    correlation: ReturnType<typeof correlationOf>;
  }): { order: Venue[]; estimates: Map<Venue, VenueCostEstimate>; trusted: boolean } => {
    const { pair, amountIn, referenceAmountOut, correlation } = args;
    // Invoked INSIDE the thunk so a synchronous throw from `refresh` becomes a caught rejection
    // rather than escaping this function and aborting the quote.
    void tryCatch((async () => refresh(pair))()).then(({ error: probeError }) => {
      if (probeError) {
        logger.warn('probe.error', {
          ...correlation,
          collateral: pair.collateral,
          loan: pair.loan,
          reason: probeFailureCode(probeError),
        });
      }
    });

    const ranked = select(pair, amountIn, referenceAmountOut);
    const estimates = new Map(ranked.map((estimate) => [estimate.venue, estimate]));
    const order = [...estimates.keys(), ...venues.filter((venue) => !estimates.has(venue))];
    if (ranked.length === 0) {
      logger.info('select.cold_default', {
        ...correlation,
        collateral: pair.collateral,
        loan: pair.loan,
        order,
      });
    }
    return { order, estimates, trusted: curveIsTrusted(ranked, venues) };
  };

  return {
    async quoteFor(request) {
      const { collateralToken, loanToken, referenceAmountOut, signal } = request;
      const correlation = correlationOf(request);

      if (venues.length === 0 && !swapFreeWithoutVenues) return { kind: 'no_config', firmCalls: 0 };

      const unwrapped = await tryResolveUnwraps(unwrappers, request, { executor, logger });
      if ('outcome' in unwrapped) return { ...unwrapped.outcome, firmCalls: 0 };
      const { resolution } = unwrapped;

      // A path already ending in the loan token can resolve before the no-venues gate when
      // `swapFreeWithoutVenues` is enabled.
      if (isAddressEqual(resolution.token, loanToken)) {
        // With no venue, accept only the `no-swap` shape: a chain that unwraps to the loan token
        // still moves assets and carries per-hop execution risk.
        if (venues.length === 0 && resolution.steps.length > 0) {
          return { kind: 'no_config', firmCalls: 0 };
        }
        return {
          ...swapFreePlan({ resolution, request, maxRouteImpactBps, logger }),
          firmCalls: 0,
        };
      }

      if (venues.length === 0) return { kind: 'no_config', firmCalls: 0 };

      const pair: VenuePair = { collateral: resolution.token, loan: loanToken };
      const { order, estimates, trusted } = venuePlanFor({
        pair,
        amountIn: resolution.amountIn,
        referenceAmountOut,
        correlation,
      });
      // A trusted winner can stop on route quality or floor, not reachability. On a transport
      // failure, including during re-quote, fall through. With untrusted ranking keep the full walk.
      const stopAfterWinner = trusted;

      // Firm-quote only the current venue. Keep the last failure so a transport error after
      // a floor miss still makes the caller back off.
      const { counted, calls } = quoteClient(httpClient, signal);
      let lastReason: QuoteFailureReason = 'no_route';
      for (const venue of order) {
        const outcome = await firmQuoteVenue({
          httpClient: counted,
          chainId,
          executor,
          venueEntry: () => entryFor(venue),
          tokenIn: resolution.token,
          amountIn: resolution.amountIn,
          steps: resolution.steps,
          decimalsOf,
          request,
          maxRouteImpactBps,
          maxSlippageBps: VENUE_MAX_SLIPPAGE_BPS[venue],
          predictedAmountOut: predictedVenueOut(estimates.get(venue), referenceAmountOut),
        });
        if (signal?.aborted) return { kind: 'failed', reason: 'timeout', firmCalls: calls() };
        if (outcome.kind === 'quote_failed') {
          lastReason = outcome.reason;
          logger.warn('quote.failed', {
            ...correlation,
            venue,
            collateral: collateralToken,
            reason: lastReason,
          });
          continue;
        }
        if (outcome.kind === 'floor_unmet') {
          lastReason = 'floor_unmet';
          // `info`, not `warn`: the floor IS the break-even repay, so during the post-maturity ramp
          // every venue misses it for every candidate on every block until the incentive catches up.
          // That is the ordinary early-ramp shape, not an anomaly to page on.
          logger.info('quote.floor_unmet', {
            ...correlation,
            venue,
            collateral: collateralToken,
            expected: outcome.swap.expectedAmountOut,
            amountOutMinimum: outcome.swap.amountOutMinimum,
            minOutSource: outcome.swap.minOutSource,
            floor: outcome.floor,
          });
          if (stopAfterWinner) break;
          continue;
        }
        if (outcome.kind === 'bad_route') {
          lastReason = 'bad_route';
          logger.warn('quote.route_quality_failed', {
            ...correlation,
            venue,
            collateral: collateralToken,
            expected: outcome.swap.expectedAmountOut,
            oracle: referenceAmountOut,
          });
          if (stopAfterWinner) break;
          continue;
        }
        logger.info('select.ok', {
          ...correlation,
          venue,
          collateral: collateralToken,
          expected: outcome.swap.expectedAmountOut,
          oracle: referenceAmountOut,
          amountOutMinimum: outcome.swap.amountOutMinimum,
          // Compare the probe prediction to the returned quote against the same oracle. Neither
          // reading is realized onchain execution.
          curveCostBps: estimates.get(venue)?.costBpsRaw ?? null,
          // Cache age of the curve those bps came off, so a fidelity reading can be attributed to
          // staleness rather than to the interpolation, and a fail-open is visible as `null`.
          curveAgeMs: estimates.get(venue)?.ageMs ?? null,
          firmQuoteCostBps: routeCostBps({
            reference: referenceAmountOut,
            amountOut: outcome.swap.expectedAmountOut,
          }),
          firmCalls: calls(),
          order,
        });
        return { kind: 'swap', plan: outcome.plan, firmCalls: calls() };
      }
      return { kind: 'failed', reason: lastReason, firmCalls: calls() };
    },
  };
}
