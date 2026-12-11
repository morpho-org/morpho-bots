import type { Address, Hex } from 'viem';

import { addressSchema } from '@repo/utils';
import { formatUnits, isAddressEqual, isHex } from 'viem';
import { z } from 'zod';

import type { RateLimitedClient } from '../http-client';
import type { PriceParameters, PriceQuote, QuoteParameters, Swap } from '../types';

import { PROBE_TAKER, RIALTO_BASE_URL, RIALTO_ROUTER } from '../constants';
import { QuoteError } from '../errors';

type RialtoEntry = { baseUrl?: string };

// The request's `sell_amount` is a human-readable decimal, but every amount in the response is a raw
// base-unit integer string.
const rawAmount = z
  .string()
  .regex(/^\d+$/)
  .transform((value) => BigInt(value));

// Both paths require allowance settlement: a Permit2 quote's calldata carries a signature placeholder
// the Executor cannot fill. The firm quote must also ask for no native value and carry whole-byte
// calldata with at least a selector.
const pricedSchema = z.object({
  settlement: z.literal('allowance'),
  chain_id: z.coerce.number(),
  sell_token: addressSchema,
  buy_token: addressSchema,
  sell_amount: rawAmount,
  buy_amount: rawAmount,
  tx: z.object({ to: addressSchema }),
});
const quotedSchema = pricedSchema.extend({
  taker: addressSchema,
  min_buy_amount: rawAmount,
  tx: z.object({
    to: addressSchema,
    data: z.custom<Hex>(
      (data) =>
        typeof data === 'string' && isHex(data) && data.length % 2 === 0 && data.length >= 10,
    ),
    value: rawAmount.refine((value) => value === 0n),
  }),
});

// Rialto rescales `sell_amount` with its own decimals, so a different size echo sells an amount the
// Executor will not hold. A different chain or pair answers another order, and a target off the
// pinned router is a route the firm quote must refuse, so the probe must not rank it either.
const answersOrder = (
  quote: z.infer<typeof pricedSchema>,
  params: QuoteParameters | PriceParameters,
  router: Address,
): boolean =>
  quote.chain_id === params.chainId &&
  isAddressEqual(quote.sell_token, params.tokenIn) &&
  isAddressEqual(quote.buy_token, params.tokenOut) &&
  quote.sell_amount === params.amountIn &&
  isAddressEqual(quote.tx.to, router);

// Rialto's `/quote` is its only price route, so the firm quote and the probe share this request.
// `settlement=allowance` because the Executor is a contract and cannot sign the Permit2 default.
async function fetchQuote(
  client: RateLimitedClient,
  entry: RialtoEntry,
  order: { params: QuoteParameters | PriceParameters; taker: string; slippageBps: number },
): Promise<{ body: unknown; router: Address }> {
  const { params } = order;
  // Fail before the HTTP call: a request on an unpinned chain or without decimals must not burn an
  // API call.
  const router = RIALTO_ROUTER[params.chainId];
  if (!router)
    throw new QuoteError('api_error', `rialto: no router pinned for chain ${params.chainId}`);
  if (params.tokenInDecimals === undefined) {
    throw new QuoteError(
      'api_error',
      'rialto: tokenInDecimals is required to denominate sell_amount',
    );
  }
  const sellAmount = formatUnits(params.amountIn, await params.tokenInDecimals());
  const body = await client.getJson<unknown>({
    venue: 'rialto',
    url: `${entry.baseUrl ?? RIALTO_BASE_URL}/quote`,
    searchParams: {
      chain_id: String(params.chainId),
      sell_token: params.tokenIn,
      buy_token: params.tokenOut,
      sell_amount: sellAmount,
      taker: order.taker,
      slippage_bps: String(order.slippageBps),
      settlement: 'allowance',
    },
  });
  return { body, router };
}

/**
 * Quotes Rialto via its one-step `/quote` endpoint, which returns ready-to-send RialtoRouter calldata
 * with `min_buy_amount` encoded in it. Output lands on `taker` (the Executor). In allowance settlement
 * the router itself pulls the sell token, so `tx.to` is both the swap target and the ERC20 `approve`
 * spender, and it must be the chain's pinned {@link RIALTO_ROUTER}. The sell amount is committed
 * offchain, so the {@link Swap} carries `amountIn: { source: 'fixed' }`.
 */
export async function quoteRialto(
  client: RateLimitedClient,
  entry: RialtoEntry,
  params: QuoteParameters,
): Promise<Swap> {
  const { body, router } = await fetchQuote(client, entry, {
    params,
    taker: params.executor,
    slippageBps: params.slippageBps,
  });
  const parsed = quotedSchema.safeParse(body);
  if (
    !parsed.success ||
    !answersOrder(parsed.data, params, router) ||
    !isAddressEqual(parsed.data.taker, params.executor) ||
    parsed.data.min_buy_amount > parsed.data.buy_amount
  ) {
    throw new QuoteError('api_error', 'rialto: quote failed validation');
  }

  const { tx, buy_amount: expectedAmountOut, min_buy_amount: amountOutMinimum } = parsed.data;
  return {
    spender: tx.to,
    target: tx.to,
    value: 0n,
    callData: tx.data,
    amountIn: { source: 'fixed', value: params.amountIn },
    expectedAmountOut,
    amountOutMinimum,
    minOutSource: 'venue',
  };
}

/**
 * Indicative Rialto price via the same `/quote` endpoint (there is no price-only route), with a
 * placeholder taker and zero slippage. Reads only `buy_amount`, which is net of Rialto's fees, so it
 * ranks against the other venues on what the Executor would receive.
 */
export async function priceRialto(
  client: RateLimitedClient,
  entry: RialtoEntry,
  params: PriceParameters,
): Promise<PriceQuote> {
  const { body, router } = await fetchQuote(client, entry, {
    params,
    taker: PROBE_TAKER,
    slippageBps: 0,
  });
  const parsed = pricedSchema.safeParse(body);
  if (!parsed.success || !answersOrder(parsed.data, params, router)) {
    throw new QuoteError('api_error', 'rialto: quote failed validation');
  }
  return { expectedAmountOut: parsed.data.buy_amount };
}
