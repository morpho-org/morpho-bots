import { getAddress } from 'viem';
import { describe, expect, it } from 'vitest';

import type { RateLimitedClient } from '../../src/http-client';
import type { PriceParameters, QuoteParameters } from '../../src/types';

import { PROBE_TAKER, RIALTO_ROUTER } from '../../src/constants';
import { QuoteError } from '../../src/errors';
import { priceRialto, quoteRialto } from '../../src/venues/rialto';

const ROUTER = RIALTO_ROUTER[4663]!;
const IMPOSTOR = getAddress('0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa');
const COLLATERAL = getAddress('0x7777777777777777777777777777777777777777');
const LOAN = getAddress('0x6666666666666666666666666666666666666666');
const EXECUTOR = getAddress('0x1111111111111111111111111111111111111111');

// 1.5 collateral tokens at 18 decimals — proves the base-units → human-readable "1.5" conversion.
const params: QuoteParameters = {
  chainId: 4663,
  tokenIn: COLLATERAL,
  tokenOut: LOAN,
  amountIn: 1_500_000_000_000_000_000n,
  slippageBps: 150,
  executor: EXECUTOR,
  referenceAmountOut: 3_000_000_000n,
  minAcceptableAmountOut: 0n,
  tokenInDecimals: async () => 18,
};

const probeParams: PriceParameters = {
  chainId: 4663,
  tokenIn: COLLATERAL,
  tokenOut: LOAN,
  amountIn: params.amountIn,
  tokenInDecimals: async () => 18,
};

function fakeClient(body: unknown) {
  const calls: { venue: string; url: string; searchParams?: Record<string, string> }[] = [];
  const client: RateLimitedClient = {
    getJson: async <T>(args: {
      venue: string;
      url: string;
      searchParams?: Record<string, string>;
    }) => {
      calls.push(args);
      return body as T;
    },
  };
  return { client, calls };
}

function okBody() {
  return {
    chain_id: 4663,
    sell_token: COLLATERAL.toLowerCase(),
    buy_token: LOAN,
    taker: EXECUTOR,
    settlement: 'allowance',
    sell_amount: '1500000000000000000',
    buy_amount: '3000500000',
    min_buy_amount: '2955000000',
    tx: { to: ROUTER, data: '0xabcdef01', value: '0' },
  };
}

describe('quoteRialto', () => {
  it('maps an allowance quote into a fixed-amount Swap on the router', async () => {
    const { client, calls } = fakeClient(okBody());
    const swap = await quoteRialto(client, {}, params);

    expect(swap).toEqual({
      spender: ROUTER,
      target: ROUTER,
      value: 0n,
      callData: '0xabcdef01',
      amountIn: { source: 'fixed', value: params.amountIn },
      expectedAmountOut: 3_000_500_000n,
      amountOutMinimum: 2_955_000_000n,
      minOutSource: 'venue',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.venue).toBe('rialto');
    expect(calls[0]?.url).toBe('https://rialto-trade-api.rialto.xyz/quote');
    expect(calls[0]?.searchParams).toEqual({
      chain_id: '4663',
      sell_token: COLLATERAL,
      buy_token: LOAN,
      sell_amount: '1.5',
      taker: EXECUTOR,
      slippage_bps: '150',
      settlement: 'allowance',
    });
  });

  it('throws api_error and makes no API call when tokenInDecimals is missing', async () => {
    const { client, calls } = fakeClient(okBody());
    const { tokenInDecimals: _omit, ...noDecimals } = params;
    await expect(quoteRialto(client, {}, noDecimals)).rejects.toMatchObject({
      reason: 'api_error',
    });
    expect(calls).toHaveLength(0);
  });

  it('throws api_error and makes no API call on a chain with no pinned router', async () => {
    const { client, calls } = fakeClient(okBody());
    await expect(quoteRialto(client, {}, { ...params, chainId: 8453 })).rejects.toMatchObject({
      reason: 'api_error',
    });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['a Permit2 quote', { settlement: 'permit2' }],
    ['a sell_amount echo that differs from the request', { sell_amount: '1499999999999999999' }],
    ['a minimum above the expected output', { min_buy_amount: '3000500001' }],
    ['a quote for another chain', { chain_id: 42161 }],
    ['a quote for another sell token', { sell_token: LOAN }],
    ['a quote for another buy token', { buy_token: COLLATERAL }],
    ['a quote paying another taker', { taker: IMPOSTOR }],
    ['a signed amount', { buy_amount: '-1' }],
    ['a quote without a transaction', { tx: undefined }],
    ['a request for native value', { tx: { to: ROUTER, data: '0xabcdef01', value: '7' } }],
    ['calldata that is not whole bytes', { tx: { to: ROUTER, data: '0xabcdef012', value: '0' } }],
    ['calldata shorter than a selector', { tx: { to: ROUTER, data: '0xabcd', value: '0' } }],
    ['a router that is not an address', { tx: { to: '0x1234', data: '0xabcdef01', value: '0' } }],
    [
      'a target other than the pinned router',
      { tx: { to: IMPOSTOR, data: '0xabcdef01', value: '0' } },
    ],
  ])('rejects %s as api_error', async (_case, patch) => {
    const { client } = fakeClient({ ...okBody(), ...patch });
    const error = await quoteRialto(client, {}, params).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QuoteError);
    expect(error).toMatchObject({ reason: 'api_error' });
  });
});

describe('priceRialto', () => {
  it('probes the quote route with a placeholder taker and zero slippage', async () => {
    const { client, calls } = fakeClient(okBody());
    expect(await priceRialto(client, { baseUrl: 'https://rialto.test' }, probeParams)).toEqual({
      expectedAmountOut: 3_000_500_000n,
    });
    expect(calls[0]?.url).toBe('https://rialto.test/quote');
    expect(calls[0]?.searchParams).toMatchObject({
      sell_amount: '1.5',
      taker: PROBE_TAKER,
      slippage_bps: '0',
      settlement: 'allowance',
    });
  });

  it.each([
    ['a quote without buy_amount', { buy_amount: undefined }],
    ['a sell_amount echo that differs from the request', { sell_amount: '1' }],
    ['a quote for another pair', { buy_token: COLLATERAL }],
    ['a Permit2 quote', { settlement: 'permit2' }],
    ['a target other than the pinned router', { tx: { to: IMPOSTOR } }],
  ])('rejects %s as api_error', async (_case, patch) => {
    const { client } = fakeClient({ ...okBody(), ...patch });
    await expect(priceRialto(client, {}, probeParams)).rejects.toMatchObject({
      reason: 'api_error',
    });
  });

  it('throws api_error and makes no API call on a chain with no pinned router', async () => {
    const { client, calls } = fakeClient(okBody());
    await expect(priceRialto(client, {}, { ...probeParams, chainId: 8453 })).rejects.toMatchObject({
      reason: 'api_error',
    });
    expect(calls).toHaveLength(0);
  });
});
