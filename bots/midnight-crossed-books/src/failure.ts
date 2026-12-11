import { rpcFailureCode } from '@repo/kit';

import { MorphoApiError, RouterApiError, TruncatedMarketListError } from './errors';

const FAILURE_CODES = [
  [MorphoApiError, 'morpho_api_failed'],
  [RouterApiError, 'router_api_failed'],
  [TruncatedMarketListError, 'market_list_truncated'],
] as const;

/** A failed read's cause, by its error's class alone, so no error text reaches the log. */
export const failureCode = (error: unknown) => {
  if (error instanceof MorphoApiError && error.cause instanceof TruncatedMarketListError)
    return 'market_list_truncated';
  return FAILURE_CODES.find(([type]) => error instanceof type)?.[1] ?? rpcFailureCode(error);
};
