import type { MarketParams } from '@morpho-org/midnight-sdk';

import { fetchMarketParams } from '@morpho-org/midnight-sdk';
import { getChainAddress } from '@morpho-org/morpho-ts';
import { assertRpcEndpointsChain, createHttpTransport } from '@repo/kit';
import { createPublicClient, isAddressEqual } from 'viem';

import type { MarketCollateralReader } from '../../config/config-source.utils';

import { isSupportedChainId, supportedChain } from '../../config/supported-chains.utils';
import { ConfigValidationError } from '../../errors';
import { executeProviderRead } from './provider-read.utils';

const pricedCollateralTokens = (params: Pick<MarketParams, 'loanToken' | 'collateralParams'>) =>
  params.collateralParams
    .map((slot) => slot.token)
    .filter((token) => !isAddressEqual(token, params.loanToken));

/**
 * Reads each market's priced collateral tokens through the SDK, batched into one multicall.
 * @remarks `fetchMarketParams` re-derives each market's id from the params it reads and checks its
 * chain and Midnight address, so a provider cannot price a market by another market's collateral.
 * It reads the SDK's Midnight address, which must therefore be the configured one.
 * @param request - The chain, its RPC endpoint and Midnight address, the read timeout, and the
 * markets to read.
 * @returns Each market's collateral tokens, without the market's own loan token.
 * @throws `ConfigValidationError` when `MIDNIGHT_ADDRESS` is not the chain's Midnight, and
 * `ProviderReadError` for a failed or inconsistent read.
 */
export const readMarketCollaterals: MarketCollateralReader = async (request) => {
  if (
    !isSupportedChainId(request.chainId) ||
    !isAddressEqual(getChainAddress(request.chainId, 'midnight'), request.midnight)
  ) {
    throw new ConfigValidationError(
      'MIDNIGHT_ADDRESS',
      'unsupported',
      "ladder.collateralSpreadBps requires the chain's canonical Midnight address",
    );
  }
  const chain = supportedChain(request.chainId);
  assertRpcEndpointsChain(chain, request.endpoints);
  const client = createPublicClient({
    chain,
    batch: { multicall: true },
    transport: createHttpTransport(request.endpoints, {
      timeoutMs: request.requestTimeoutMs,
    }),
  });
  const entries = await Promise.all(
    request.marketIds.map(async (marketId) => {
      const params = await executeProviderRead('rpc', 'market-collaterals', () =>
        fetchMarketParams(client, { marketId }),
      );
      return [marketId, pricedCollateralTokens(params)] as const;
    }),
  );
  return new Map(entries);
};
