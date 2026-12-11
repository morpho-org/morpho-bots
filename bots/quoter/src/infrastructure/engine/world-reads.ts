import type { IMarket } from '@morpho-org/midnight-sdk';
import type { Address, Hex } from 'viem';

import { midnightAbi } from '@morpho-org/midnight-sdk';
import { blueAbi, blueAdaptiveCurveIrmAbi } from '@morpho-org/morpho-sdk/abis';
import { BlueMarketUtils, BlueSharesMath } from '@morpho-org/morpho-sdk/utils';
import { getChainAddress } from '@morpho-org/morpho-ts';
import { blockTagAt } from '@repo/kit';
import { erc20Abi, getAbiItem, isAddressEqual, zeroAddress } from 'viem';

import type { SignerCash, WorldCash, WorldPosition } from '../../application/engine/world';
import type { BlueCallbackConfig } from '../../application/setup/setup-check.service';
import type { ConfigService } from '../../config/config.service';
import type { OwnedOverlapBookOffer } from '../../domain/intentional-overlap';
import type { MakerOfferGroup } from '../provider/offer-groups.utils';
import type { ReadClient } from '../provider/read-clients';

import { LadderAdapterError } from '../../errors';
import { readLadderBookOffers } from '../ladder/ladder-book.utils';
import { readMakerOfferGroups } from '../provider/offer-groups.utils';
import { lensMarket, lensPosition, readMarketLens } from './market-lens.sol';

/** One block, as every chain read of a poll is pinned to it by its hash. */
export type WorldBlock = Readonly<{ number: bigint; hash: Hex; timestamp: bigint }>;

/**
 * The raw reads world polls and preparations make; production reads the chain and the API, tests
 * replace it.
 */
export type WorldReads = Readonly<{
  /** The latest block's number, hash and timestamp, read together. */
  readLatestBlock: () => Promise<WorldBlock>;
  /** A market's state at `block`. */
  readMarket: (marketId: Hex, block: WorldBlock) => Promise<IMarket>;
  /** The maker's offer groups as the API indexes them now; not pinned to a block. */
  readGroups: () => Promise<readonly MakerOfferGroup[]>;
  /** A market's takeable book from the API now; not pinned to a block. */
  readBook: (marketId: Hex) => Promise<readonly OwnedOverlapBookOffer[]>;
  /**
   * The maker's position in each market, accrued to `block` and its credit again to `redeemBy`,
   * read together, in `marketIds` order: one market's failure is its own entry; a failure of the
   * whole read rejects.
   */
  readPositions: (
    marketIds: readonly Hex[],
    block: WorldBlock,
    redeemBy: bigint,
  ) => Promise<readonly PromiseSettledResult<WorldPosition>[]>;
  /**
   * The maker's loan-token balance at `block`, with its Midnight allowance, or, while a callback is
   * configured, the callback's supply in its Blue Market instead.
   */
  readCash: (block: WorldBlock) => Promise<WorldCash>;
  /** Each group's consumption at `block`, in `groupIds` order. */
  readConsumed: (groupIds: readonly Hex[], block: WorldBlock) => Promise<readonly bigint[]>;
}>;

const consumedAbi = [getAbiItem({ abi: midnightAbi, name: 'consumed' })];

/**
 * The production world reads: the maker's offer groups and each ladder book from the Morpho API,
 * and every chain value pinned to the block it is asked at by hash (EIP-1898), so a read the node
 * cannot serve at that block fails rather than reading another fork's block of the same height.
 * Markets and positions come from one batched lens read per call ({@link readMarketLens}). With a
 * callback, its Blue position and market are read in place of the maker's allowance, and its supply
 * shares are converted to assets as Blue's `withdraw` rounds them, down, from the stored totals.
 * @param config - Validated runtime config: chain, API, timeouts, the maker, and any callback.
 * @param client - The process's shared chain read client.
 * @returns The production reads; no request is made until called.
 */
export const createWorldReads = (config: ConfigService, client: ReadClient): WorldReads => {
  const maker = config.identity.maker;
  const expected = {
    chainId: config.chainId,
    midnight: getChainAddress(config.chainId, 'midnight'),
  };
  const readLens = (marketIds: readonly Hex[], block: WorldBlock) =>
    readMarketLens(client, {
      midnight: expected.midnight,
      user: maker,
      marketIds,
      blockHash: block.hash,
    });
  return {
    readLatestBlock: async () => {
      const { number, hash, timestamp } = await client.getBlock({ blockTag: 'latest' });
      return { number, hash, timestamp };
    },
    readMarket: async (marketId, block) =>
      lensMarket(await readLens([marketId], block), { ...expected, marketId }),
    readGroups: () =>
      readMakerOfferGroups({
        adapterError: LadderAdapterError,
        chainId: config.chainId,
        maker,
        morphoApiBaseUrl: config.morphoApiBaseUrl,
        requestTimeoutMs: config.requestTimeoutMs,
      }),
    readBook: (marketId) =>
      readLadderBookOffers({
        baseUrl: config.morphoApiBaseUrl,
        marketIds: [marketId],
        timeoutMs: config.requestTimeoutMs,
      }),
    readPositions: async (marketIds, block, redeemBy) => {
      const outputs = await readLens(marketIds, block);
      return Promise.allSettled(
        marketIds.map(async (marketId) =>
          lensPosition(outputs, {
            ...expected,
            marketId,
            user: maker,
            timestamp: block.timestamp,
            redeemBy,
          }),
        ),
      );
    },
    readCash: async (block) => {
      const blockTag = blockTagAt(block.hash);
      const callback = config.callback;
      const [cashBalance, funding] = await Promise.all([
        client.readContract({
          address: config.setup.loanAsset,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [maker],
          blockTag,
        }),
        callback === undefined
          ? client
              .readContract({
                address: config.setup.loanAsset,
                abi: erc20Abi,
                functionName: 'allowance',
                args: [maker, config.setup.midnight],
                blockTag,
              })
              .then((allowance) => ({ allowance }))
          : Promise.all([
              client.readContract({
                address: getChainAddress(config.chainId, 'morpho'),
                abi: blueAbi,
                functionName: 'position',
                args: [callback.blueMarketId, callback.address],
                blockTag,
              }),
              client.readContract({
                address: getChainAddress(config.chainId, 'morpho'),
                abi: blueAbi,
                functionName: 'market',
                args: [callback.blueMarketId],
                blockTag,
              }),
            ]).then(
              ([[supplyShares], [totalSupplyAssets, totalSupplyShares, totalBorrowAssets]]) => ({
                parked: {
                  assets: BlueSharesMath.toAssets(
                    supplyShares,
                    totalSupplyAssets,
                    totalSupplyShares,
                    'Down',
                  ),
                  liquidityAssets: totalSupplyAssets - totalBorrowAssets,
                },
              }),
            ),
      ]);
      return { cashBalance, ...funding };
    },
    readConsumed: (groupIds, block) =>
      client.multicall({
        contracts: groupIds.map(
          (groupId) =>
            ({
              address: config.setup.midnight,
              abi: consumedAbi,
              functionName: 'consumed',
              args: [maker, groupId],
            }) as const,
        ),
        allowFailure: false,
        blockTag: blockTagAt(block.hash),
      }),
  };
};

/**
 * A Blue Market's supply totals as Blue accrues them at `block` before it prices a supply there:
 * interest at the IRM's view of the borrow rate since the last update, and its fee shares. A Market
 * with no IRM, or already updated at `block`, accrues nothing. Any Blue IRM answers the
 * `borrowRateView` the adaptive curve IRM's ABI declares.
 */
const accruedSupply = async (
  client: ReadClient,
  block: WorldBlock,
  {
    params,
    market: [
      totalSupplyAssets,
      totalSupplyShares,
      totalBorrowAssets,
      totalBorrowShares,
      lastUpdate,
      fee,
    ],
  }: Readonly<{
    params: BlueCallbackConfig['marketParams'];
    market: readonly [bigint, bigint, bigint, bigint, bigint, bigint];
  }>,
) => {
  const elapsed = block.timestamp - lastUpdate;
  if (elapsed <= 0n || isAddressEqual(params.irm, zeroAddress))
    return { totalSupplyAssets, totalSupplyShares };
  const market = {
    totalSupplyAssets,
    totalSupplyShares,
    totalBorrowAssets,
    totalBorrowShares,
    lastUpdate,
    fee,
  };
  const borrowRate = await client.readContract({
    address: params.irm,
    abi: blueAdaptiveCurveIrmAbi,
    functionName: 'borrowRateView',
    args: [params, market],
    blockTag: blockTagAt(block.hash),
  });
  const { interest, feeShares } = BlueMarketUtils.getAccruedInterest(borrowRate, market, elapsed);
  return {
    totalSupplyAssets: totalSupplyAssets + interest,
    totalSupplyShares: totalSupplyShares + feeShares,
  };
};

/**
 * The read of the signer's loan-token balance at a block, by hash, and in supply mode its approval
 * of Blue and the callback market's supply totals, accrued as Blue accrues them before a supply.
 * @param config - Validated runtime config: chain, loan token, funding mode, and the callback.
 * @param client - The process's shared chain read client.
 * @param signer - The account whose cash funds the callback: the maker in a dry run.
 * @returns The read; no request is made until called.
 */
export const createSignerCashRead =
  (config: ConfigService, client: ReadClient, signer: Address) =>
  async (block: WorldBlock): Promise<SignerCash> => {
    const blockTag = blockTagAt(block.hash);
    const blue = getChainAddress(config.chainId, 'morpho');
    const callback = config.funding?.mode === 'supply' ? config.callback : undefined;
    const [cashBalance, supply] = await Promise.all([
      client.readContract({
        address: config.setup.loanAsset,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [signer],
        blockTag,
      }),
      callback &&
        Promise.all([
          client.readContract({
            address: config.setup.loanAsset,
            abi: erc20Abi,
            functionName: 'allowance',
            args: [signer, blue],
            blockTag,
          }),
          client.readContract({
            address: blue,
            abi: blueAbi,
            functionName: 'market',
            args: [callback.blueMarketId],
            blockTag,
          }),
        ]).then(async ([allowance, market]) => ({
          allowance,
          ...(await accruedSupply(client, block, { params: callback.marketParams, market })),
        })),
    ]);
    return { cashBalance, ...(supply && { blue: supply }) };
  };
