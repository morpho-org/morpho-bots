import { describe, expect, test } from 'vitest';

import { base, ethereum, robinhood } from '../src/chains';
import { NamedRpcSourceConfigError } from '../src/errors';
import {
  namedRpcStack,
  optionalRpcEndpointsFromEnvironment,
  parseNamedRpcProviderOrder,
  rpcEndpointsFromEnvironment,
} from '../src/named-rpc-source';
import { alchemyRpcEndpoint, erpcRpcEndpoint } from '../src/rpc-endpoint';
import { rpcProviderLimits } from '../src/rpc-limits';

describe('named RPC sources', () => {
  test.each([
    [ethereum, 'eth-mainnet'],
    [base, 'base-mainnet'],
    [robinhood, 'robinhood-mainnet'],
  ])('builds the chain-bound Alchemy endpoint for $name', (chain, subdomain) => {
    const endpoint = alchemyRpcEndpoint(chain, 'alchemy-key');

    expect(endpoint).toEqual({
      chainId: chain.id,
      source: { kind: 'alchemy' },
      url: `https://${subdomain}.g.alchemy.com/v2`,
      request: { headers: { Authorization: 'Bearer alchemy-key' } },
    });
  });

  test('rejects an unsupported Alchemy chain without retaining the credential', () => {
    const credential = 'never-print-this';

    expect(() => alchemyRpcEndpoint({ id: 10 }, credential)).toThrow(
      'does not have a configured endpoint for chain 10',
    );
    try {
      alchemyRpcEndpoint({ id: 10 }, credential);
    } catch (error) {
      expect(error).toBeInstanceOf(NamedRpcSourceConfigError);
      expect(error).not.toHaveProperty('cause');
      expect(String(error)).not.toContain(credential);
    }
  });

  test.each(['cache', 'experimental', 'realtime'] as const)(
    'builds the chain-bound eRPC %s endpoint with header authentication',
    (pool) => {
      const endpoint = erpcRpcEndpoint(base, {
        baseUrl: 'https://bots-rpc.example/rpc/',
        pool,
        secret: 'erpc-secret',
      });

      expect(endpoint).toEqual({
        chainId: base.id,
        source: { kind: 'erpc', pool },
        url: `https://bots-rpc.example/rpc/${pool}/evm/8453`,
        request: { headers: { 'X-ERPC-Secret-Token': 'erpc-secret' } },
      });
      expect(rpcProviderLimits(endpoint)).toBeUndefined();
    },
  );

  test.each(['cache', 'experimental', 'realtime'] as const)(
    'does not apply the legacy rpc.morpho.dev cap to the named %s pool',
    (pool) => {
      const endpoint = erpcRpcEndpoint(base, {
        baseUrl: 'https://rpc.morpho.dev',
        pool,
        secret: 'erpc-secret',
      });

      expect(endpoint.source).toEqual({ kind: 'erpc', pool });
      expect(rpcProviderLimits(endpoint)).toBeUndefined();
    },
  );

  test.each([
    ['not a URL', 'must be an absolute HTTPS URL'],
    ['http://bots-rpc.example', 'must be an HTTPS origin'],
    ['https://user@bots-rpc.example', 'must be an HTTPS origin'],
    ['https://bots-rpc.example?secret=secret', 'must be an HTTPS origin'],
    ['https://bots-rpc.example#fragment', 'must be an HTTPS origin'],
  ])('rejects an unsafe eRPC base URL', (baseUrl, expected) => {
    expect(() =>
      erpcRpcEndpoint(base, {
        baseUrl,
        pool: 'realtime',
        secret: 'never-print-this',
      }),
    ).toThrow(expected);
  });

  test.each([
    ['alchemy', () => alchemyRpcEndpoint(base, ' ')],
    [
      'erpc',
      () =>
        erpcRpcEndpoint(base, {
          baseUrl: 'https://bots-rpc.example',
          pool: 'realtime',
          secret: ' ',
        }),
    ],
  ])('rejects a missing %s credential without embedding it in the URL', (_, build) => {
    expect(build).toThrow('must be set');
  });

  test.each([
    ['alchemy', 'part-one\npart-two', (credential: string) => alchemyRpcEndpoint(base, credential)],
    [
      'erpc',
      'part-one\u0000part-two',
      (credential: string) =>
        erpcRpcEndpoint(base, {
          baseUrl: 'https://bots-rpc.example',
          pool: 'realtime',
          secret: credential,
        }),
    ],
  ])('rejects a malformed %s header without retaining the credential', (_, credential, build) => {
    let rejected: unknown;
    try {
      build(credential);
    } catch (error) {
      rejected = error;
    }

    expect(rejected).toBeInstanceOf(NamedRpcSourceConfigError);
    expect(String(rejected)).toContain('must be a valid HTTP header value');
    expect(String(rejected)).not.toContain(credential);
    expect(rejected).not.toHaveProperty('cause');
  });

  test('builds an ordered relay stack without making the eRPC fallback a relay', () => {
    const endpoints = namedRpcStack({
      chain: base,
      providers: ['alchemy', 'erpc'],
      role: 'relay',
      alchemy: { apiKey: 'alchemy-key' },
      erpc: {
        baseUrl: 'https://bots-rpc.example',
        pool: 'realtime',
        secret: 'erpc-secret',
      },
    });

    expect(endpoints.map(({ source }) => source.kind)).toEqual(['alchemy', 'erpc']);
  });

  test('rejects eRPC as the primary relay but accepts it for read-only use', () => {
    const config = {
      chain: base,
      providers: ['erpc'] as const,
      erpc: {
        baseUrl: 'https://bots-rpc.example',
        pool: 'realtime' as const,
        secret: 'erpc-secret',
      },
    };

    expect(() => namedRpcStack({ ...config, role: 'relay' })).toThrow(
      'must select alchemy first for transaction relay',
    );
    expect(namedRpcStack({ ...config, role: 'read' })[0].source).toEqual({
      kind: 'erpc',
      pool: 'realtime',
    });
  });

  test.each([
    ['', 'must be a comma-separated list'],
    ['alchemy,other', 'must be a comma-separated list'],
    ['alchemy,alchemy', 'must not contain duplicate providers'],
  ])('rejects an invalid provider order', (value, expected) => {
    expect(() => parseNamedRpcProviderOrder('RPC_PROVIDERS', value)).toThrow(expected);
  });

  test('parses provider order and surrounding whitespace deterministically', () => {
    expect(parseNamedRpcProviderOrder('RPC_PROVIDERS', ' alchemy, erpc ')).toEqual([
      'alchemy',
      'erpc',
    ]);
  });

  test('preserves URL-compatible mode and rejects mixed source modes', () => {
    expect(
      rpcEndpointsFromEnvironment(
        base,
        { RPC_URL: 'https://primary.example', RPC_URL_FALLBACK: 'https://fallback.example' },
        { role: 'relay' },
      ).map(({ url }) => url),
    ).toEqual(['https://primary.example', 'https://fallback.example']);
    expect(() =>
      rpcEndpointsFromEnvironment(
        base,
        {
          RPC_PROVIDERS: 'alchemy',
          ALCHEMY_API_KEY: 'alchemy-key',
          RPC_URL: 'https://custom.example',
        },
        { role: 'relay' },
      ),
    ).toThrow('cannot be combined with RPC_URL or RPC_URL_FALLBACK');
  });

  test.each([
    'https://fallback.example/evm/8453/',
    'https://fallback.example/evm/8453?route=archive/',
  ])('preserves a URL-mode fallback ending in a meaningful slash', (fallback) => {
    expect(
      rpcEndpointsFromEnvironment(
        base,
        {
          RPC_URL: 'https://primary.example',
          RPC_URL_FALLBACK: ` ${fallback} `,
        },
        { role: 'relay' },
      )[1]?.url,
    ).toBe(fallback);
  });

  test('builds a separate optional named reference stack', () => {
    const environment = {
      REFERENCE_RPC_PROVIDERS: 'erpc',
      REFERENCE_ERPC_POOL: 'cache',
      ERPC_BASE_URL: 'https://bots-rpc.example',
      ERPC_SECRET: 'erpc-secret',
    };

    expect(
      optionalRpcEndpointsFromEnvironment(base, environment, {
        role: 'read',
        scope: 'REFERENCE_RPC',
      })?.[0],
    ).toMatchObject({
      source: { kind: 'erpc', pool: 'cache' },
      url: 'https://bots-rpc.example/cache/evm/8453',
    });
    expect(
      optionalRpcEndpointsFromEnvironment(
        base,
        {},
        {
          role: 'read',
          scope: 'REFERENCE_RPC',
        },
      ),
    ).toBeUndefined();
  });

  test('keeps credentials and URLs out of configuration errors', () => {
    const environment = {
      RPC_PROVIDERS: 'erpc',
      ERPC_BASE_URL: 'not-a-url-with-secret',
      ERPC_POOL: 'realtime',
      ERPC_SECRET: 'never-print-this',
    };

    try {
      rpcEndpointsFromEnvironment(base, environment, { role: 'read' });
    } catch (error) {
      expect(String(error)).not.toContain(environment.ERPC_BASE_URL);
      expect(String(error)).not.toContain(environment.ERPC_SECRET);
    }
  });
});
