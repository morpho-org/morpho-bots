import type { Hex } from 'viem';

import {
  MarketParams,
  MarketUtils,
  MAX_CONTINUOUS_FEE,
  midnightAbi,
} from '@morpho-org/midnight-sdk';
import { blueAbi, blueAdaptiveCurveIrmAbi } from '@morpho-org/morpho-sdk/abis';
import { getChainAddress } from '@morpho-org/morpho-ts';
import { base, rpcEndpoints } from '@repo/kit';
import {
  createClient,
  custom,
  encodeAbiParameters,
  encodeFunctionResult,
  getAbiItem,
  isAddressEqual,
  slice,
  toFunctionSelector,
  zeroAddress,
} from 'viem';
import { afterEach, describe, expect, test, vi } from 'vitest';

import type { ConfigService } from '../../../src/config/config.service';

import {
  createSignerCashRead,
  createWorldReads,
} from '../../../src/infrastructure/engine/world-reads';
import {
  createReadClients,
  type ReadClient,
} from '../../../src/infrastructure/provider/read-clients';

const CHAIN_ID = 8453;
const maker: Hex = '0x1111111111111111111111111111111111111111';
const marketId: Hex = `0x${'11'.repeat(32)}`;
const group: Hex = `0x${'22'.repeat(32)}`;
const HELD: Hex = `0x${'aa'.repeat(32)}`;
const REORGED: Hex = `0x${'bb'.repeat(32)}`;
const blockOf = (hash: Hex) => ({ number: 7n, hash, timestamp: 1_000n });
const POSITION = toFunctionSelector(getAbiItem({ abi: blueAbi, name: 'position' }));

const provider = {
  chainId: CHAIN_ID,
  endpoints: rpcEndpoints(base, 'https://rpc.example'),
  referenceEndpoints: undefined,
  requestTimeoutMs: 1_000,
} satisfies Parameters<typeof createReadClients>[0];

const config = {
  ...provider,
  morphoApiBaseUrl: 'https://api.example',
  identity: { maker },
  setup: {
    loanAsset: '0x3333333333333333333333333333333333333333',
    midnight: getChainAddress(CHAIN_ID, 'midnight'),
  },
} as unknown as ConfigService;

type RpcRequest = Readonly<{ id: number; method: string; params: readonly unknown[] }>;

/**
 * A node that holds only the block `HELD` at height 7, as after a reorg replaced `REORGED`: a call
 * pinned to a hash it does not hold fails, as EIP-1898 requires, and every call's block parameter
 * is recorded.
 */
const node = (result?: (call: { to: Hex; data: Hex }) => Hex | undefined) => {
  const blocks: unknown[] = [];
  const answer = (request: RpcRequest) => {
    if (request.method === 'eth_chainId') return { result: `0x${CHAIN_ID.toString(16)}` };
    if (request.method !== 'eth_call') return { error: { code: -32601, message: 'unsupported' } };
    const block = request.params[1];
    blocks.push(block);
    if ((block as { blockHash?: Hex } | undefined)?.blockHash !== HELD)
      return { error: { code: -32000, message: 'header not found' } };
    return {
      result:
        result?.(request.params[0] as { to: Hex; data: Hex }) ??
        encodeAbiParameters([{ type: 'uint256' }], [42n]),
    };
  };
  vi.stubGlobal('fetch', async (_: unknown, init: { body: string }) => {
    const body = JSON.parse(init.body) as RpcRequest | RpcRequest[];
    const reply = (request: RpcRequest) => ({ jsonrpc: '2.0', id: request.id, ...answer(request) });
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(reply) : reply(body)), {
      headers: { 'content-type': 'application/json' },
    });
  });
  return blocks;
};

afterEach(() => {
  vi.unstubAllGlobals();
});

const [marketTuple] = getAbiItem({ abi: midnightAbi, name: 'toMarket' }).outputs;

/** The batched lens read's answer, `(Output[] results, uint256[] skipped)`, as viem decodes it. */
const lensAnswer = [
  {
    type: 'tuple[]',
    components: [
      { ...marketTuple, name: 'market' },
      {
        name: 'state',
        type: 'tuple',
        components: getAbiItem({ abi: midnightAbi, name: 'marketState' }).outputs,
      },
      {
        name: 'position',
        type: 'tuple',
        components: getAbiItem({ abi: midnightAbi, name: 'position' }).outputs,
      },
      { name: 'collateral', type: 'uint128[]' },
    ],
  },
  { type: 'uint256[]' },
] as const;

const lensParams = {
  chainId: BigInt(CHAIN_ID),
  midnight: config.setup.midnight,
  loanToken: config.setup.loanAsset,
  collateralParams: [
    {
      token: '0x4200000000000000000000000000000000000006',
      lltv: 860_000_000_000_000_000n,
      liquidationCursor: 300_000_000_000_000_000n,
      oracle: '0x663BECd10daE6C4A3Dcd89F1d76c1174199639B9',
    },
  ],
  maturity: 2_000n,
  rcfThreshold: 0n,
  enterGate: zeroAddress,
  liquidatorGate: zeroAddress,
} as const;
const lensMarketId = MarketUtils.toId(new MarketParams(lensParams));

const lensRead = (continuousFee: number) =>
  encodeAbiParameters(lensAnswer, [
    [
      {
        market: lensParams,
        state: {
          totalUnits: 0n,
          lossFactor: 0n,
          withdrawable: 0n,
          continuousFeeCredit: 0n,
          settlementFeeCbp0: 0,
          settlementFeeCbp1: 0,
          settlementFeeCbp2: 0,
          settlementFeeCbp3: 0,
          settlementFeeCbp4: 0,
          settlementFeeCbp5: 0,
          settlementFeeCbp6: 0,
          continuousFee,
          tickSpacing: 1,
        },
        position: {
          credit: 0n,
          pendingFee: 0n,
          lastLossFactor: 0n,
          lastAccrual: 1_000n,
          debt: 0n,
          collateralBitmap: 0n,
        },
        collateral: [0n],
      },
    ],
    [],
  ]);

describe('the production world reads', () => {
  test('read each chain value at the block they are pinned to by hash', async () => {
    const blocks = node();
    const reads = createWorldReads(config, createReadClients(config).chain);

    expect(await reads.readCash(blockOf(HELD))).toEqual({ cashBalance: 42n, allowance: 42n });
    expect(blocks).toEqual([
      { blockHash: HELD, requireCanonical: true },
      { blockHash: HELD, requireCanonical: true },
    ]);
  });

  test("read a callback's Blue supply in place of the allowance, at the same block, as Blue rounds it", async () => {
    const blue = getChainAddress(CHAIN_ID, 'morpho');
    const blocks = node((call) => {
      if (!isAddressEqual(call.to, blue)) return undefined;
      return slice(call.data, 0, 4) === POSITION
        ? encodeFunctionResult({
            abi: blueAbi,
            functionName: 'position',
            result: [1_000_000n, 0n, 0n],
          })
        : encodeFunctionResult({
            abi: blueAbi,
            functionName: 'market',
            result: [1_000n, 2_000_000n, 400n, 400_000n, 1n, 0n],
          });
    });
    const reads = createWorldReads(
      Object.assign(Object.create(config) as ConfigService, {
        callback: {
          address: '0x5555555555555555555555555555555555555555',
          blueMarketId: `0x${'66'.repeat(32)}`,
          marketParams: {} as never,
        },
      }),
      createReadClients(config).chain,
    );

    expect(await reads.readCash(blockOf(HELD))).toEqual({
      cashBalance: 42n,
      parked: { assets: 333n, liquidityAssets: 600n },
    });
    expect(blocks).toEqual(
      Array.from({ length: 3 }, () => ({ blockHash: HELD, requireCanonical: true })),
    );
  });

  test('fail every chain read at a block the node no longer holds, never reading by number', async () => {
    const blocks = node();
    const reads = createWorldReads(config, createReadClients(config).chain);
    const block = blockOf(REORGED);

    await expect(reads.readCash(block)).rejects.toThrow();
    await expect(reads.readConsumed([group], block)).rejects.toThrow();
    await expect(reads.readMarket(marketId, block)).rejects.toThrow();
    const positions = await reads
      .readPositions([marketId], block, block.timestamp)
      .catch((error: unknown) => [{ status: 'rejected' as const, reason: error }]);
    expect(positions.map((position) => position.status)).toEqual(['rejected']);
    expect(blocks.length).toBeGreaterThanOrEqual(5);
    for (const pinned of blocks)
      expect(pinned).toEqual({ blockHash: REORGED, requireCanonical: true });
  });

  test('refuse an encoded continuous fee Midnight cannot hold, for the market and its position', async () => {
    const answer = lensRead(Number(MAX_CONTINUOUS_FEE) + 1);
    const client = createClient({
      chain: base,
      transport: custom({ request: async () => answer }),
    }) as unknown as ReadClient;
    const reads = createWorldReads(config, client);
    const block = blockOf(HELD);
    const refused = expect.objectContaining({
      name: 'LadderAdapterError',
      operation: 'market-continuous-fee',
    });

    await expect(reads.readMarket(lensMarketId, block)).rejects.toThrow(refused);
    expect(await reads.readPositions([lensMarketId], block, block.timestamp)).toEqual([
      { status: 'rejected', reason: refused },
    ]);
  });
});

describe("the signer's cash read", () => {
  const signer: Hex = '0x2222222222222222222222222222222222222222';
  const irm: Hex = '0x4444444444444444444444444444444444444444';
  const WAD = 10n ** 18n;
  const MARKET_STATE = [10n ** 12n, WAD, 5n * 10n ** 11n, WAD / 2n, 900n, WAD / 10n] as const;
  const funded = (funding: object, marketIrm: Hex = irm) =>
    Object.assign(Object.create(config) as ConfigService, {
      funding,
      callback: {
        address: '0x5555555555555555555555555555555555555555',
        blueMarketId: `0x${'66'.repeat(32)}`,
        marketParams: {
          loanToken: config.setup.loanAsset,
          collateralToken: '0x7777777777777777777777777777777777777777',
          oracle: '0x8888888888888888888888888888888888888888',
          irm: marketIrm,
          lltv: 860_000_000_000_000_000n,
        },
      },
    });
  const answering = (rate: bigint) => (call: { to: Hex; data: Hex }) => {
    if (isAddressEqual(call.to, getChainAddress(CHAIN_ID, 'morpho')))
      return encodeFunctionResult({ abi: blueAbi, functionName: 'market', result: MARKET_STATE });
    if (isAddressEqual(call.to, irm))
      return encodeFunctionResult({
        abi: blueAdaptiveCurveIrmAbi,
        functionName: 'borrowRateView',
        result: rate,
      });
    return undefined;
  };

  const interest = 500_000n;
  const feeShares = (50_000n * (WAD + 10n ** 6n)) / (10n ** 12n + interest - 50_000n + 1n);
  test.each([
    { name: 'with an IRM', irm, calls: 4, accrued: interest, fee: feeShares },
    { name: 'without an IRM, reading no rate', irm: zeroAddress, calls: 3, accrued: 0n, fee: 0n },
  ])(
    "prices a supply on the market's totals as Blue accrues them at the read block, $name",
    async ({ irm: marketIrm, calls, accrued, fee }) => {
      const blocks = node(answering(10_000_000_000n));
      const read = createSignerCashRead(
        funded({ mode: 'supply', minimumSupplyAssets: 1n }, marketIrm),
        createReadClients(config).chain,
        signer,
      );

      expect(await read(blockOf(HELD))).toEqual({
        cashBalance: 42n,
        blue: {
          allowance: 42n,
          totalSupplyAssets: 10n ** 12n + accrued,
          totalSupplyShares: WAD + fee,
        },
      });
      expect(blocks).toEqual(
        Array.from({ length: calls }, () => ({ blockHash: HELD, requireCanonical: true })),
      );
    },
  );

  test('reads only the balance in return mode', async () => {
    const blocks = node(answering(10_000_000_000n));
    const read = createSignerCashRead(
      funded({ mode: 'return' }),
      createReadClients(config).chain,
      signer,
    );

    expect(await read(blockOf(HELD))).toEqual({ cashBalance: 42n });
    expect(blocks).toHaveLength(1);
  });
});
