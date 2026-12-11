import { defineChain } from 'viem';
import { describe, expect, it } from 'vitest';

import type { RpcEndpoint } from '../src/rpc-endpoint';

import { base, ethereum, robinhood } from '../src/chains';
import { InvalidRpcEndpointError } from '../src/errors';
import { isRpcEndpointEqual, rpcEndpoint, rpcEndpoints } from '../src/rpc-endpoint';
import {
  RPC_PROVIDER_LIMITS,
  RPC_PROVIDER_LIMITS_PROVENANCE,
  rpcProviderLimits,
} from '../src/rpc-limits';

describe('rpcEndpoint', () => {
  it.each([
    ['https://eth-mainnet.g.alchemy.com/v2/key', 'alchemy'],
    ['https://alchemy.com/v2/key', 'custom'],
    ['https://eth-mainnet.alchemy.com/v2/key', 'custom'],
    ['https://g.alchemy.com/v2/key', 'custom'],
    ['https://rpc.morpho.dev/base', 'erpc'],
    ['http://127.0.0.1:8545', 'custom'],
    ['https://example.com/alchemy.com?next=https://rpc.morpho.dev', 'custom'],
    ['https://alchemy.com.example.org', 'custom'],
  ] as const)('identifies %s as %s from hostname boundaries only', (url, kind) => {
    expect(rpcEndpoint(base, url).source.kind).toBe(kind);
  });

  it('identifies primary and fallback independently and preserves order', () => {
    const endpoints = rpcEndpoints(
      base,
      'https://base.g.alchemy.com/v2/primary',
      'https://rpc.morpho.dev/base',
    );
    expect(endpoints.map(({ source }) => source.kind)).toEqual(['alchemy', 'erpc']);
  });

  it('compares the complete effective endpoint identity', () => {
    const primary = rpcEndpoint(base, 'https://rpc.example', {
      request: { headers: { authorization: 'primary' } },
    });
    expect(isRpcEndpointEqual(primary, rpcEndpoint(base, 'https://rpc.example'))).toBe(false);
    expect(
      isRpcEndpointEqual(
        primary,
        rpcEndpoint(base, 'https://rpc.example', {
          request: { headers: { Authorization: 'primary' } },
        }),
      ),
    ).toBe(true);
  });

  it.each([
    [undefined, 'missing'],
    ['', 'missing'],
    ['not a URL', 'malformed'],
    ['ws://rpc.example', 'malformed'],
  ] as const)('rejects an invalid primary without echoing it', (url, reason) => {
    let error: unknown;
    try {
      rpcEndpoint(base, url);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(InvalidRpcEndpointError);
    expect(String(error)).toContain(reason);
    if (url) expect(String(error)).not.toContain(url);
  });
});

describe('rpcProviderLimits', () => {
  it.each([ethereum, base, robinhood])('finds both measured providers for $name', (chain) => {
    expect(
      rpcProviderLimits(rpcEndpoint(chain, 'https://chain.g.alchemy.com/v2/key')),
    ).toMatchObject({ ethCallGasCap: 550_000_000 });
    expect(rpcProviderLimits(rpcEndpoint(chain, 'https://rpc.morpho.dev/pool'))).toMatchObject({
      ethCallGasCap: 550_000_000,
    });
  });

  it('states no provider cap for custom or unknown sources', () => {
    expect(rpcProviderLimits(rpcEndpoint(base, 'http://localhost:8545'))).toBeUndefined();
    const unknown = defineChain({
      id: 123_456,
      name: 'Unknown',
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [] } },
    });
    expect(
      rpcProviderLimits(rpcEndpoint(unknown, 'https://unknown.g.alchemy.com/v2/key')),
    ).toBeUndefined();
  });

  it('does not trust a forged source descriptor', () => {
    const custom = rpcEndpoint(base, 'https://custom.example');
    const forged: RpcEndpoint = { ...custom, source: { kind: 'alchemy' } };
    expect(rpcProviderLimits(forged)).toBeUndefined();
  });

  it('ignores a structural source override passed through the URL factory', () => {
    const options = { position: 'primary' as const, source: { kind: 'alchemy' as const } };
    const endpoint = rpcEndpoint(base, 'https://custom.example', options);

    expect(endpoint.source).toEqual({ kind: 'custom' });
    expect(rpcProviderLimits(endpoint)).toBeUndefined();
  });

  it('does not give another named eRPC pool the historical rpc.morpho.dev floor', () => {
    const custom = rpcEndpoint(base, 'https://bot-owned.example');
    const named: RpcEndpoint = {
      ...custom,
      source: { kind: 'erpc', pool: 'bot-owned' },
    };
    expect(rpcProviderLimits(named)).toBeUndefined();
    expect(RPC_PROVIDER_LIMITS[base.id]).toEqual({
      alchemy: { ethCallGasCap: 550_000_000 },
      'erpc:rpc.morpho.dev': { ethCallGasCap: 550_000_000 },
    });
  });

  it('attributes the shared constants to their actual historical basis', () => {
    expect(RPC_PROVIDER_LIMITS_PROVENANCE).toEqual({
      source: 'bots#522: provider saturation probes copied from the apps predecessor',
      status: 'unrefreshed',
    });
  });
});
