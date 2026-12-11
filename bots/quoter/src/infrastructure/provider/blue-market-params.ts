import { blueAbi } from '@morpho-org/morpho-sdk/abis';
import { BlueMarketUtils, readContractRestructured } from '@morpho-org/morpho-sdk/utils';
import { getChainAddress } from '@morpho-org/morpho-ts';
import { assertRpcEndpointsChain, createHttpTransport } from '@repo/kit';
import { createPublicClient, isAddressEqual, zeroAddress } from 'viem';

import type { BlueMarketParamsReader } from '../../config/config-source.utils';

import { supportedChain } from '../../config/supported-chains.utils';
import { ConfigValidationError, ProviderResponseError } from '../../errors';
import { executeProviderRead } from './provider-read.utils';

/**
 * Reads a Morpho Blue Market's params from the chain's Blue in the pinned address registry.
 * @param request - The chain, its RPC endpoint, the read timeout, and the market id.
 * @returns The market's params, which hash to the requested id.
 * @throws `ConfigValidationError` when Blue holds no market with that id, `ProviderReadError` for a
 * failed read, and `ProviderResponseError` when the params returned hash to another id.
 */
export const readBlueMarketParams: BlueMarketParamsReader = async (request) => {
  const chain = supportedChain(request.chainId);
  assertRpcEndpointsChain(chain, request.endpoints);
  const client = createPublicClient({
    chain,
    transport: createHttpTransport(request.endpoints, {
      timeoutMs: request.requestTimeoutMs,
    }),
  });
  const { loanToken, collateralToken, oracle, irm, lltv } = await executeProviderRead(
    'rpc',
    'callback-market-params',
    () =>
      readContractRestructured(client, {
        address: getChainAddress(request.chainId, 'morpho'),
        abi: blueAbi,
        functionName: 'idToMarketParams',
        args: [request.marketId],
      }),
  );
  const marketParams = { loanToken, collateralToken, oracle, irm, lltv };
  const empty =
    lltv === 0n &&
    [loanToken, collateralToken, oracle, irm].every((address) =>
      isAddressEqual(address, zeroAddress),
    );
  if (empty) {
    throw new ConfigValidationError(
      'CALLBACK_BLUE_MARKET_ID',
      'unknown-market',
      'CALLBACK_BLUE_MARKET_ID names no Morpho Blue Market on the configured chain',
    );
  }
  if (BlueMarketUtils.getMarketId(marketParams) !== request.marketId) {
    throw new ProviderResponseError(
      'rpc',
      'callback-market-params',
      'Morpho Blue returned the params of another market',
    );
  }
  return marketParams;
};
