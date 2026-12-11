import { chainFacts } from '@morpho-org/viem-dlc/chains';
import { defineChain } from 'viem';
import { describe, expect, it } from 'vitest';

import { base, ethereum, robinhood } from '../src/chains';
import { createDeploylessClient } from '../src/client';
import { rpcEndpoints } from '../src/rpc-endpoint';

describe('bot RPC chains', () => {
  it('pins IDs, measured block intervals, DLC facts and multicall metadata', () => {
    expect(ethereum).toMatchObject({
      id: 1,
      blockTime: 12_000,
      contracts: {
        multicall3: {
          address: '0xca11bde05977b3631167028862be2a173976ca11',
          blockCreated: 14_353_601,
        },
      },
    });
    expect(base).toMatchObject({
      id: 8453,
      blockTime: 200,
      contracts: {
        multicall3: {
          address: '0xca11bde05977b3631167028862be2a173976ca11',
          blockCreated: 5_022,
        },
      },
    });
    expect(robinhood).toMatchObject({
      id: 4663,
      blockTime: 100,
      contracts: { multicall3: { address: '0xca11bde05977b3631167028862be2a173976ca11' } },
    });
    expect([ethereum, base, robinhood].map(chainFacts)).toEqual(
      Array.from({ length: 3 }, () => ({
        ethCall: { gasWhenUnspecified: 'providerCap', gasAboveCap: 'clamped' },
        maxInitcodeSize: 49_152,
      })),
    );
  });

  it('keeps facts on a supported-chain fork and refuses an unrelated chain without facts', () => {
    const fork = defineChain({ ...base, name: 'Base fork' });
    expect(() =>
      createDeploylessClient({
        chain: fork,
        endpoints: rpcEndpoints(fork, 'http://localhost:8545'),
      }),
    ).not.toThrow();

    const unrelated = defineChain({
      id: 123_456,
      name: 'Unrelated',
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [] } },
    });
    expect(() =>
      createDeploylessClient({
        chain: unrelated,
        endpoints: rpcEndpoints(unrelated, 'http://localhost:8545'),
      }),
    ).toThrow(/chain facts/i);
  });
});
