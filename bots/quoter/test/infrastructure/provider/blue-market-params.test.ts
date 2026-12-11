import { BlueMarketUtils } from '@morpho-org/morpho-sdk/utils';
import { getChainAddress } from '@morpho-org/morpho-ts';
import { base, rpcEndpoint } from '@repo/kit';
import { zeroAddress } from 'viem';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { ConfigValidationError, ProviderResponseError } from '../../../src/errors';
import { readBlueMarketParams } from '../../../src/infrastructure/provider/blue-market-params';

const marketParams = {
  loanToken: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  collateralToken: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf',
  oracle: '0x663BECd10daE6C4A3Dcd89F1d76c1174199639B9',
  irm: '0x46415998764C29aB2a25CbeA6254146D50D22687',
  lltv: 860_000_000_000_000_000n,
} as const;
const marketId = BlueMarketUtils.getMarketId(marketParams);
const read = vi.hoisted(() => ({ params: undefined as unknown, request: undefined as unknown }));

vi.mock('@morpho-org/morpho-sdk/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@morpho-org/morpho-sdk/utils')>()),
  readContractRestructured: vi.fn(async (_client: unknown, request: unknown) => {
    read.request = request;
    return read.params;
  }),
}));

const request = {
  chainId: 8453,
  endpoints: [rpcEndpoint(base, 'http://127.0.0.1:1')] as const,
  requestTimeoutMs: 1,
  marketId,
} as const;

describe('readBlueMarketParams', () => {
  beforeEach(() => {
    read.params = { id: marketId, ...marketParams };
    read.request = undefined;
  });

  test("reads the market's params from the chain's Blue", async () => {
    await expect(readBlueMarketParams(request)).resolves.toEqual(marketParams);
    expect(read.request).toMatchObject({
      address: getChainAddress(8453, 'morpho'),
      functionName: 'idToMarketParams',
      args: [marketId],
    });
  });

  test('refuses an id Blue holds no market for', async () => {
    read.params = {
      loanToken: zeroAddress,
      collateralToken: zeroAddress,
      oracle: zeroAddress,
      irm: zeroAddress,
      lltv: 0n,
    };

    await expect(readBlueMarketParams(request)).rejects.toThrow(
      new ConfigValidationError(
        'CALLBACK_BLUE_MARKET_ID',
        'unknown-market',
        'CALLBACK_BLUE_MARKET_ID names no Morpho Blue Market on the configured chain',
      ),
    );
  });

  test('refuses params that hash to another market', async () => {
    read.params = { ...marketParams, lltv: 945_000_000_000_000_000n };

    await expect(readBlueMarketParams(request)).rejects.toBeInstanceOf(ProviderResponseError);
  });
});
