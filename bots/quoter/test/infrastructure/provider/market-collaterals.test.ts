import type { Address, Hex } from 'viem';

import { getChainAddress } from '@morpho-org/morpho-ts';
import { base, rpcEndpoint } from '@repo/kit';
import { describe, expect, test, vi } from 'vitest';

import { ConfigValidationError } from '../../../src/errors';
import { readMarketCollaterals } from '../../../src/infrastructure/provider/market-collaterals';

const usdc: Address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const weth: Address = '0x4200000000000000000000000000000000000006';
const cbBtc: Address = '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf';
const marketId: Hex = `0x${'55'.repeat(32)}`;
const slot = (token: Address) => ({ token, lltv: 0n, oracle: weth, liquidationCursor: 0n });

vi.mock('@morpho-org/midnight-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@morpho-org/midnight-sdk')>()),
  fetchMarketParams: vi.fn(async () => ({
    loanToken: usdc,
    collateralParams: [slot(weth), slot('0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'), slot(cbBtc)],
  })),
}));

const request = (midnight: Address) => ({
  chainId: 8453,
  endpoints: [rpcEndpoint(base, 'http://127.0.0.1:1')] as const,
  midnight,
  requestTimeoutMs: 1,
  marketIds: [marketId],
});

describe('readMarketCollaterals', () => {
  test("refuses a Midnight address other than the chain's, before any read", async () => {
    await expect(
      readMarketCollaterals(request('0x2222222222222222222222222222222222222222')),
    ).rejects.toThrow(
      new ConfigValidationError(
        'MIDNIGHT_ADDRESS',
        'unsupported',
        "ladder.collateralSpreadBps requires the chain's canonical Midnight address",
      ),
    );
  });

  test('prices every collateral but the loan token, in market order', async () => {
    const collaterals = await readMarketCollaterals(request(getChainAddress(8453, 'midnight')));

    expect(collaterals).toEqual(new Map([[marketId, [weth, cbBtc]]]));
  });
});
