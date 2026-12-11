import type { Chain } from 'viem';

import { InvalidRpcEndpointError, NamedRpcSourceConfigError } from './errors';

export type ErpcPool = 'cache' | 'experimental' | 'realtime';
export type RpcSource =
  | Readonly<{ kind: 'alchemy' }>
  | Readonly<{ kind: 'erpc'; pool: string }>
  | Readonly<{ kind: 'custom' }>;

export type RpcEndpoint = Readonly<{
  chainId: number;
  url: string;
  source: RpcSource;
  request?: Readonly<{ headers?: Readonly<Record<string, string>> }>;
}>;

export type RpcEndpoints = readonly [RpcEndpoint, ...RpcEndpoint[]];

export type RpcEndpointOptions = Readonly<{
  position?: 'primary' | 'fallback';
  request?: RpcEndpoint['request'];
}>;

const trustedSource = Symbol('trustedRpcSource');
type TrustedRpcEndpoint = RpcEndpoint & Readonly<{ [trustedSource]: RpcSource }>;
type TrustedRpcEndpointOptions = RpcEndpointOptions & Readonly<{ source?: RpcSource }>;
const hasTrustedSource = (endpoint: RpcEndpoint): endpoint is TrustedRpcEndpoint =>
  trustedSource in endpoint;

const sourceFromHostname = (hostname: string): RpcSource => {
  const normalized = hostname.toLowerCase();
  if (normalized.endsWith('.g.alchemy.com')) {
    return { kind: 'alchemy' };
  }
  if (normalized === 'rpc.morpho.dev') {
    return { kind: 'erpc', pool: 'rpc.morpho.dev' };
  }
  return { kind: 'custom' };
};

const alchemySubdomains: Readonly<Partial<Record<number, string>>> = {
  1: 'eth-mainnet',
  4663: 'robinhood-mainnet',
  8453: 'base-mainnet',
};

const requiredCredential = (value: string, setting: string) => {
  const credential = value.trim();
  if (credential === '') {
    throw new NamedRpcSourceConfigError(setting, 'must be set');
  }
  try {
    if (new Headers({ Authorization: credential }).get('Authorization') !== credential) {
      throw new TypeError();
    }
  } catch {
    throw new NamedRpcSourceConfigError(setting, 'must be a valid HTTP header value');
  }
  return credential;
};

const trustedRpcEndpoint = (
  chain: Pick<Chain, 'id'>,
  url: string | undefined,
  options: TrustedRpcEndpointOptions = {},
): RpcEndpoint => {
  const { position = 'primary', request, source } = options;
  const value = url?.trim();
  if (!value) throw new InvalidRpcEndpointError(position, 'missing');
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new InvalidRpcEndpointError(position, 'malformed');
    }
    const endpoint: RpcEndpoint = {
      chainId: chain.id,
      url: value,
      source: source ?? sourceFromHostname(parsed.hostname),
      ...(request === undefined ? {} : { request }),
    };
    Object.defineProperty(endpoint, trustedSource, { value: endpoint.source });
    return endpoint;
  } catch (error) {
    if (error instanceof InvalidRpcEndpointError) throw error;
    throw new InvalidRpcEndpointError(position, 'malformed');
  }
};

export const alchemyRpcEndpoint = (
  chain: Pick<Chain, 'id'>,
  apiKey: string,
  options: Pick<RpcEndpointOptions, 'position'> = {},
): RpcEndpoint => {
  const subdomain = alchemySubdomains[chain.id];
  if (subdomain === undefined) {
    throw new NamedRpcSourceConfigError(
      'ALCHEMY_API_KEY',
      `does not have a configured endpoint for chain ${chain.id}`,
    );
  }
  return trustedRpcEndpoint(chain, `https://${subdomain}.g.alchemy.com/v2`, {
    ...options,
    source: { kind: 'alchemy' },
    request: {
      headers: { Authorization: `Bearer ${requiredCredential(apiKey, 'ALCHEMY_API_KEY')}` },
    },
  });
};

export const erpcRpcEndpoint = (
  chain: Pick<Chain, 'id'>,
  { baseUrl, pool, secret }: Readonly<{ baseUrl: string; pool: ErpcPool; secret: string }>,
  options: Pick<RpcEndpointOptions, 'position'> = {},
): RpcEndpoint => {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new NamedRpcSourceConfigError('ERPC_BASE_URL', 'must be an absolute HTTPS URL');
  }
  if (
    base.protocol !== 'https:' ||
    base.username !== '' ||
    base.password !== '' ||
    base.search !== '' ||
    base.hash !== ''
  ) {
    throw new NamedRpcSourceConfigError(
      'ERPC_BASE_URL',
      'must be an HTTPS origin without credentials, query, or fragment',
    );
  }
  base.pathname = `${base.pathname.replace(/\/+$/, '')}/${pool}/evm/${chain.id}`;
  return trustedRpcEndpoint(chain, base.toString(), {
    ...options,
    source: { kind: 'erpc', pool },
    request: {
      headers: { 'X-ERPC-Secret-Token': requiredCredential(secret, 'ERPC_SECRET') },
    },
  });
};

export const rpcEndpoint = (
  chain: Pick<Chain, 'id'>,
  url: string | undefined,
  options: RpcEndpointOptions = {},
): RpcEndpoint => {
  const { position, request } = options;
  return trustedRpcEndpoint(chain, url, {
    ...(position === undefined ? {} : { position }),
    ...(request === undefined ? {} : { request }),
  });
};

export const rpcSourceOf = (endpoint: RpcEndpoint): RpcSource => {
  if (hasTrustedSource(endpoint)) return endpoint[trustedSource];
  return sourceFromHostname(new URL(endpoint.url).hostname);
};

export const rpcEndpointFetchOptions = (endpoint: RpcEndpoint) =>
  endpoint.request?.headers === undefined
    ? undefined
    : { headers: endpoint.request.headers, redirect: 'error' as const };

export const isRpcEndpointEqual = (left: RpcEndpoint, right: RpcEndpoint): boolean => {
  if (
    left.chainId !== right.chainId ||
    left.url !== right.url ||
    left.source.kind !== right.source.kind ||
    (left.source.kind === 'erpc' &&
      (right.source.kind !== 'erpc' || left.source.pool !== right.source.pool))
  ) {
    return false;
  }
  const byName = ([left]: [string, string], [right]: [string, string]) => left.localeCompare(right);
  const leftHeaders = [...new Headers(left.request?.headers).entries()].toSorted(byName);
  const rightHeaders = [...new Headers(right.request?.headers).entries()].toSorted(byName);
  return JSON.stringify(leftHeaders) === JSON.stringify(rightHeaders);
};

export const rpcEndpoints = (
  chain: Pick<Chain, 'id'>,
  primaryUrl: string | undefined,
  fallbackUrl?: string,
): RpcEndpoints => [
  rpcEndpoint(chain, primaryUrl),
  ...(fallbackUrl ? [rpcEndpoint(chain, fallbackUrl, { position: 'fallback' })] : []),
];

export const assertRpcEndpointsChain = (
  chain: Pick<Chain, 'id'>,
  endpoints: RpcEndpoints,
): void => {
  for (const endpoint of endpoints) {
    if (endpoint.chainId !== chain.id) {
      throw new InvalidRpcEndpointError(
        endpoint === endpoints[0] ? 'primary' : 'fallback',
        'malformed',
      );
    }
  }
};
