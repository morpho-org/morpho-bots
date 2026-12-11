import type { RpcEndpoint } from './rpc-endpoint';

import { base, ethereum, robinhood } from './chains';
import { rpcSourceOf } from './rpc-endpoint';

type RpcLimitSource = 'alchemy' | 'erpc:rpc.morpho.dev';

export type RpcProviderLimits = Readonly<{
  ethCallGasCap: number;
}>;

export const RPC_PROVIDER_LIMITS_PROVENANCE = {
  source: 'bots#522: provider saturation probes copied from the apps predecessor',
  status: 'unrefreshed',
} as const;

export const RPC_PROVIDER_LIMITS: Readonly<
  Partial<Record<number, Readonly<Record<RpcLimitSource, RpcProviderLimits>>>>
> = {
  [ethereum.id]: {
    alchemy: { ethCallGasCap: 550_000_000 },
    'erpc:rpc.morpho.dev': { ethCallGasCap: 550_000_000 },
  },
  [base.id]: {
    alchemy: { ethCallGasCap: 550_000_000 },
    'erpc:rpc.morpho.dev': { ethCallGasCap: 550_000_000 },
  },
  [robinhood.id]: {
    alchemy: { ethCallGasCap: 550_000_000 },
    'erpc:rpc.morpho.dev': { ethCallGasCap: 550_000_000 },
  },
};

export const rpcProviderLimits = (endpoint: RpcEndpoint): RpcProviderLimits | undefined => {
  const recognized = rpcSourceOf(endpoint);
  if (recognized.kind !== endpoint.source.kind) return undefined;
  const source: RpcLimitSource | undefined =
    recognized.kind === 'alchemy'
      ? 'alchemy'
      : recognized.kind === 'erpc' && recognized.pool === 'rpc.morpho.dev'
        ? 'erpc:rpc.morpho.dev'
        : undefined;
  return source === undefined ? undefined : RPC_PROVIDER_LIMITS[endpoint.chainId]?.[source];
};
