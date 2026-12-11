import type { Chain } from 'viem';

import type { ErpcPool, RpcEndpoints } from './rpc-endpoint';

import { NamedRpcSourceConfigError } from './errors';
import { alchemyRpcEndpoint, erpcRpcEndpoint, rpcEndpoints } from './rpc-endpoint';

export type NamedRpcProvider = 'alchemy' | 'erpc';

export type AlchemySourceArgs = {
  apiKey: string;
};

export type ErpcSourceArgs = {
  baseUrl: string;
  pool: ErpcPool;
  secret: string;
};

type NamedRpcStackConfig = {
  chain: Pick<Chain, 'id'>;
  providers: readonly [NamedRpcProvider, ...NamedRpcProvider[]];
  role: 'read' | 'relay';
  alchemy?: AlchemySourceArgs;
  erpc?: ErpcSourceArgs;
};

export const namedRpcStack = ({
  chain,
  providers,
  role,
  alchemy: alchemyConfig,
  erpc: erpcConfig,
}: NamedRpcStackConfig): RpcEndpoints => {
  if (role === 'relay' && providers[0] === 'erpc') {
    throw new NamedRpcSourceConfigError(
      'RPC_PROVIDERS',
      'must select alchemy first for transaction relay',
    );
  }
  const build = (provider: NamedRpcProvider, index: number) => {
    const position = index === 0 ? 'primary' : 'fallback';
    if (provider === 'alchemy') {
      if (alchemyConfig === undefined) {
        throw new NamedRpcSourceConfigError(
          'ALCHEMY_API_KEY',
          'must be set when Alchemy is selected',
        );
      }
      return alchemyRpcEndpoint(chain, alchemyConfig.apiKey, { position });
    }
    if (erpcConfig === undefined) {
      throw new NamedRpcSourceConfigError(
        'ERPC_SECRET',
        'and ERPC_BASE_URL must be set when eRPC is selected',
      );
    }
    return erpcRpcEndpoint(chain, erpcConfig, { position });
  };
  const [primary, ...fallbacks] = providers;
  return [build(primary, 0), ...fallbacks.map((provider, index) => build(provider, index + 1))];
};

const isNamedRpcProvider = (provider: string): provider is NamedRpcProvider =>
  provider === 'alchemy' || provider === 'erpc';

export const parseNamedRpcProviderOrder = (
  setting: string,
  value: string,
): readonly [NamedRpcProvider, ...NamedRpcProvider[]] => {
  const providers = value.split(',').map((provider) => provider.trim());
  if (!providers.every(isNamedRpcProvider)) {
    throw new NamedRpcSourceConfigError(
      setting,
      'must be a comma-separated list containing only alchemy and erpc',
    );
  }
  if (new Set(providers).size !== providers.length) {
    throw new NamedRpcSourceConfigError(setting, 'must not contain duplicate providers');
  }
  const [primary, ...fallbacks] = providers;
  if (primary === undefined) {
    throw new NamedRpcSourceConfigError(setting, 'must select at least one provider');
  }
  return [primary, ...fallbacks];
};

type RpcEnvironment = Readonly<Record<string, string | undefined>>;

type RpcEnvironmentOptions = {
  role: 'read' | 'relay';
  scope?: 'RPC' | 'REFERENCE_RPC';
};

const rpcEnvironmentSettings = {
  RPC: {
    providers: 'RPC_PROVIDERS',
    url: 'RPC_URL',
    fallback: 'RPC_URL_FALLBACK',
    pool: 'ERPC_POOL',
  },
  REFERENCE_RPC: {
    providers: 'REFERENCE_RPC_PROVIDERS',
    url: 'REFERENCE_RPC_URL',
    fallback: undefined,
    pool: 'REFERENCE_ERPC_POOL',
  },
} as const;

const erpcPool = (setting: string, value: string | undefined): ErpcPool => {
  const pool = value?.trim();
  if (pool === 'cache' || pool === 'experimental' || pool === 'realtime') {
    return pool;
  }
  throw new NamedRpcSourceConfigError(setting, 'must be cache, experimental, or realtime');
};

const namedRpcStackFromEnvironment = ({
  chain,
  environment,
  providersSetting,
  providersValue,
  poolSetting,
  role,
}: {
  chain: Pick<Chain, 'id'>;
  environment: RpcEnvironment;
  providersSetting: string;
  providersValue: string;
  poolSetting: string;
  role: RpcEnvironmentOptions['role'];
}) => {
  const providers = parseNamedRpcProviderOrder(providersSetting, providersValue);
  const alchemyConfig = providers.includes('alchemy')
    ? { apiKey: environment.ALCHEMY_API_KEY ?? '' }
    : undefined;
  const erpcConfig = providers.includes('erpc')
    ? {
        baseUrl: environment.ERPC_BASE_URL ?? '',
        pool: erpcPool(poolSetting, environment[poolSetting]),
        secret: environment.ERPC_SECRET ?? '',
      }
    : undefined;
  return namedRpcStack({
    chain,
    providers,
    role,
    ...(alchemyConfig === undefined ? {} : { alchemy: alchemyConfig }),
    ...(erpcConfig === undefined ? {} : { erpc: erpcConfig }),
  });
};

export const rpcEndpointsFromEnvironment = (
  chain: Pick<Chain, 'id'>,
  environment: RpcEnvironment,
  { role, scope = 'RPC' }: RpcEnvironmentOptions,
): RpcEndpoints => {
  const settings = rpcEnvironmentSettings[scope];
  const providersValue = environment[settings.providers]?.trim();
  const url = environment[settings.url]?.trim();
  const fallbackUrl =
    settings.fallback === undefined ? undefined : environment[settings.fallback]?.trim();

  if (providersValue !== undefined && providersValue !== '') {
    if (url || fallbackUrl) {
      throw new NamedRpcSourceConfigError(
        settings.providers,
        `cannot be combined with ${settings.url}${settings.fallback ? ` or ${settings.fallback}` : ''}`,
      );
    }
    return namedRpcStackFromEnvironment({
      chain,
      environment,
      providersSetting: settings.providers,
      providersValue,
      poolSetting: settings.pool,
      role,
    });
  }
  if (!url) {
    throw new NamedRpcSourceConfigError(
      settings.url,
      'must be set when named providers are not used',
    );
  }
  return rpcEndpoints(chain, url, fallbackUrl);
};

export const optionalRpcEndpointsFromEnvironment = (
  chain: Pick<Chain, 'id'>,
  environment: RpcEnvironment,
  options: RpcEnvironmentOptions,
): RpcEndpoints | undefined => {
  const scope = options.scope ?? 'RPC';
  const settings = rpcEnvironmentSettings[scope];
  const providers = environment[settings.providers]?.trim();
  const url = environment[settings.url]?.trim();
  if (!providers && !url) return undefined;
  return rpcEndpointsFromEnvironment(chain, environment, options);
};
