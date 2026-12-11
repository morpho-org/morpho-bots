import type { EIP1193RequestFn, PublicRpcSchema, Transport } from 'viem';

import { deployless, failover, rateLimiter } from '@morpho-org/viem-dlc/transports';
import { http } from 'viem';

import type { RpcEndpoint, RpcEndpoints } from './rpc-endpoint';

import { rpcEndpointFetchOptions } from './rpc-endpoint';
import { rpcProviderLimits } from './rpc-limits';

const RPC_TIMEOUT_MS = 30_000;

export const LENS_CLIENT_BUDGET = {
  maxRequestsPerSecond: 100,
  maxBurstRequests: 300,
  maxConcurrentRequests: 100,
} as const;

export type PlainTransportOptions = Readonly<{
  timeoutMs?: number;
}>;

export type SendTransportOptions = Readonly<{
  timeoutMs?: number;
}>;

export type LensTransportOptions = PlainTransportOptions &
  Readonly<{
    batchSize?: number;
  }>;

const httpTransport = (endpoint: RpcEndpoint, options?: PlainTransportOptions) =>
  http(endpoint.url, {
    timeout: options?.timeoutMs ?? RPC_TIMEOUT_MS,
    fetchOptions: rpcEndpointFetchOptions(endpoint),
  });

export function createHttpTransport(
  endpoints: RpcEndpoints,
  options?: PlainTransportOptions,
): Transport {
  const [primary, ...fallbacks] = endpoints;
  if (fallbacks.length === 0) return httpTransport(primary, options);
  return failover([
    httpTransport(primary, options),
    ...fallbacks.map((endpoint) => httpTransport(endpoint, options)),
  ]);
}

export const createSendTransport = (
  endpoints: RpcEndpoints,
  options?: SendTransportOptions,
): Transport => httpTransport(endpoints[0], options);

export function createDeploylessTransport(
  endpoints: RpcEndpoints,
  options?: LensTransportOptions,
): Transport<'viem-dlc-deployless'> {
  const branch = (endpoint: RpcEndpoint) =>
    deployless(rateLimiter(httpTransport(endpoint, options), [LENS_CLIENT_BUDGET]), {
      gasLimit: rpcProviderLimits(endpoint)?.ethCallGasCap,
      batchSize: options?.batchSize,
    });
  const [primary, ...fallbacks] = endpoints;
  if (fallbacks.length === 0) return branch(primary);
  return asDeploylessTransport(failover([branch(primary), ...fallbacks.map(branch)]));
}

function asDeploylessTransport(
  transport: Transport<string, unknown, EIP1193RequestFn<PublicRpcSchema>>,
): Transport<'viem-dlc-deployless'> {
  // Every branch is deployless; failover overwrites the aggregate transport's type label.
  return ((params: Parameters<typeof transport>[0]) => {
    const config = transport(params);
    return {
      ...config,
      config: {
        ...config.config,
        key: 'viem-dlc-deployless',
        name: '[viem-dlc] deployless',
        type: 'viem-dlc-deployless',
      },
    };
  }) as Transport<'viem-dlc-deployless'>;
}
