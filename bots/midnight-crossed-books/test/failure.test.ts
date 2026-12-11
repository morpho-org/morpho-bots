import { LEAK_URL, poisoned, SECRET } from '@repo/kit/testing';
import { HttpRequestError, TimeoutError } from 'viem';
import { describe, expect, it } from 'vitest';

import { MorphoApiError, RouterApiError, TruncatedMarketListError } from '../src/errors';
import { failureCode } from '../src/failure';

describe('failureCode', () => {
  it.each([
    {
      failure: 'a Morpho API failure',
      error: poisoned(new MorphoApiError({ endpoint: LEAK_URL })),
      code: 'morpho_api_failed',
    },
    {
      failure: 'a router API failure',
      error: poisoned(new RouterApiError({ endpoint: LEAK_URL, status: 500 })),
      code: 'router_api_failed',
    },
    {
      failure: 'a truncated market list, as the Morpho API service wraps it',
      error: poisoned(
        new MorphoApiError({
          endpoint: LEAK_URL,
          cause: poisoned(new TruncatedMarketListError(3)),
        }),
      ),
      code: 'market_list_truncated',
    },
    {
      failure: 'a failed RPC call',
      error: poisoned(new HttpRequestError({ url: LEAK_URL })),
      code: 'rpc_failed',
    },
    {
      failure: 'a timed-out RPC call',
      error: poisoned(new TimeoutError({ body: {}, url: LEAK_URL })),
      code: 'rpc_timeout',
    },
    { failure: 'any other error', error: poisoned(new Error(SECRET)), code: 'unknown' },
  ])('names $failure by its class alone', ({ error, code }) => {
    expect(failureCode(error)).toBe(code);
  });
});
