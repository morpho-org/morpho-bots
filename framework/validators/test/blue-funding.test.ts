import type { Payload, TxPayload } from '@repo/kernel';
import type { Address, Hex } from 'viem';

import { blueAbi } from '@morpho-org/blue-sdk-viem';
import { midnightAbi } from '@morpho-org/midnight-sdk';
import { getChainAddress, UnsupportedChainIdError } from '@morpho-org/morpho-ts';
import { encodeFunctionData, erc20Abi, getAddress, maxUint256, zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';

import type { BlueFundingConfig } from '../src';

import { blueFundingValidator } from '../src';
import { itReadsAsRecorded } from './recorded-readings';

const CHAIN_ID = 8453;
const MORPHO = getChainAddress(CHAIN_ID, 'morpho');
const USDC = getChainAddress(CHAIN_ID, 'usdc');
const SIGNER = getAddress('0x4444444444444444444444444444444444444444');
const MAKER = getAddress('0x5555555555555555555555555555555555555555');
const CALLBACK = getAddress('0x6666666666666666666666666666666666666666');
const OTHER_TOKEN = getAddress('0x7777777777777777777777777777777777777777');
const CONTEXT = { account: SIGNER, chainId: CHAIN_ID };

const MARKET = {
  loanToken: USDC,
  collateralToken: getAddress('0x8888888888888888888888888888888888888888'),
  oracle: getAddress('0x9999999999999999999999999999999999999999'),
  irm: getAddress('0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa'),
  lltv: 860_000_000_000_000_000n,
};
const OTHER_MARKET = { ...MARKET, lltv: 915_000_000_000_000_000n };

const SUPPLYING: BlueFundingConfig = {
  chainId: CHAIN_ID,
  signer: SIGNER,
  mode: 'supply',
  callback: CALLBACK,
  market: MARKET,
};
const RETURNING: BlueFundingConfig = {
  chainId: CHAIN_ID,
  signer: SIGNER,
  mode: 'return',
  maker: MAKER,
  loanToken: USDC,
};

const tx = (to: string, data: Hex, overrides: Partial<TxPayload> = {}): TxPayload => ({
  kind: 'tx',
  to,
  data,
  value: 0n,
  ...overrides,
});

const supply = ({
  market = MARKET,
  assets = 1_000_000n,
  shares = 0n,
  onBehalf = CALLBACK,
  data = '0x',
}: {
  market?: typeof MARKET;
  assets?: bigint;
  shares?: bigint;
  onBehalf?: Address;
  data?: Hex;
} = {}) =>
  encodeFunctionData({
    abi: blueAbi,
    functionName: 'supply',
    args: [market, assets, shares, onBehalf, data],
  });
const approve = (spender = MORPHO, amount = maxUint256) =>
  encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] });
const transfer = (recipient = MAKER, amount = 1_000_000n) =>
  encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [recipient, amount] });
const transferFrom = encodeFunctionData({
  abi: erc20Abi,
  functionName: 'transferFrom',
  args: [SIGNER, MAKER, 1_000_000n],
});

const blue = (data: Hex) => tx(MORPHO, data);
const usdc = (data: Hex) => tx(USDC, data);
const typed: Payload = {
  kind: 'typed',
  domain: { name: 'Morpho', chainId: BigInt(CHAIN_ID), verifyingContract: MORPHO },
  types: { Authorization: [{ name: 'authorized', type: 'address' }] },
  primaryType: 'Authorization',
  message: { authorized: SIGNER },
};
const release: Payload = { kind: 'release', channel: 'midnight-api', message: {} };

const at = (
  payload: Payload,
  overrides: { witness?: unknown; account?: string; chainId?: number } = {},
) => ({
  payload,
  ...('witness' in overrides && { witness: overrides.witness }),
  context: { account: overrides.account ?? SIGNER, chainId: overrides.chainId ?? CHAIN_ID },
});

describe('blueFundingValidator readings', () => {
  itReadsAsRecorded(
    new URL('readings/blue-funding-supply.json', import.meta.url),
    blueFundingValidator(SUPPLYING),
    () => ({
      'an approval of Blue for the maximum': at(usdc(approve())),
      'a supply by assets to the market for the callback': at(blue(supply())),
      'a supply in uppercase hex': at(blue(`0x${supply().slice(2).toUpperCase()}`)),
      'a Blue withdraw': at(
        blue(
          encodeFunctionData({
            abi: blueAbi,
            functionName: 'withdraw',
            args: [MARKET, 1_000_000n, 0n, CALLBACK, SIGNER],
          }),
        ),
      ),
      'a Blue borrow': at(
        blue(
          encodeFunctionData({
            abi: blueAbi,
            functionName: 'borrow',
            args: [MARKET, 1_000_000n, 0n, SIGNER, SIGNER],
          }),
        ),
      ),
      'a Blue setAuthorization': at(
        blue(
          encodeFunctionData({
            abi: blueAbi,
            functionName: 'setAuthorization',
            args: [SIGNER, true],
          }),
        ),
      ),
      'a supply by shares': at(blue(supply({ assets: 0n, shares: 1_000_000n }))),
      'a supply of nothing': at(blue(supply({ assets: 0n }))),
      'a supply to another market': at(blue(supply({ market: OTHER_MARKET }))),
      'a supply on behalf of the signer': at(blue(supply({ onBehalf: SIGNER }))),
      'a supply with callback data': at(blue(supply({ data: '0x01' }))),
      'an approval of another spender': at(usdc(approve(CALLBACK))),
      'an approval for less than the maximum': at(usdc(approve(MORPHO, maxUint256 - 1n))),
      'an approval on another token': at(tx(OTHER_TOKEN, approve())),
      'a transfer to the maker outside return mode': at(usdc(transfer())),
      'value attached': at(tx(MORPHO, supply(), { value: 1n })),
      'a witness attached': at(blue(supply()), { witness: {} }),
      'another sender': at(blue(supply()), { account: MAKER }),
      'a kernel on another chain': at(blue(supply()), { chainId: 1 }),
      'a multicall to Blue': at(
        blue(
          encodeFunctionData({ abi: midnightAbi, functionName: 'multicall', args: [[supply()]] }),
        ),
      ),
      'a typed payload': at(typed),
      'a release': at(release),
    }),
  );

  itReadsAsRecorded(
    new URL('readings/blue-funding-return.json', import.meta.url),
    blueFundingValidator(RETURNING),
    () => ({
      'a transfer of the loan token to the maker': at(usdc(transfer())),
      'a transfer to the callback': at(usdc(transfer(CALLBACK))),
      'a transfer of nothing': at(usdc(transfer(MAKER, 0n))),
      'a transfer with trailing calldata': at(usdc(`${transfer()}00`)),
      'an approval of Blue in return mode': at(usdc(approve())),
      'a supply in return mode': at(blue(supply())),
      "a transferFrom of the signer's tokens": at(usdc(transferFrom)),
    }),
  );
});

describe('blueFundingValidator', () => {
  const supplying = blueFundingValidator(SUPPLYING);
  const returning = blueFundingValidator(RETURNING);
  const NOTHING = { ok: true, creates: [], exposes: [], carries: [], retires: [], consumes: {} };

  it('claims only transactions to Blue and the loan token outside return mode, in any address case', () => {
    expect(supplying.claims(tx(MORPHO.toLowerCase(), supply()))).toBe(true);
    expect(supplying.claims(tx(USDC.toLowerCase(), approve()))).toBe(true);
    expect(supplying.claims(tx(OTHER_TOKEN, approve()))).toBe(false);
    expect(supplying.claims(tx('not-an-address', approve()))).toBe(false);
    expect(supplying.claims(typed)).toBe(false);
    expect(supplying.claims(release)).toBe(false);
  });

  it('claims only transactions to the loan token in return mode', () => {
    expect(returning.claims(tx(USDC.toLowerCase(), transfer()))).toBe(true);
    expect(returning.claims(blue(supply()))).toBe(false);
    expect(returning.claims(tx(OTHER_TOKEN, transfer()))).toBe(false);
  });

  it.each([
    ['an unknown mode', { ...RETURNING, mode: 'drain' }, 'mode is neither supply nor return'],
    [
      'a chain ID that is not a number',
      { ...RETURNING, chainId: Number.NaN },
      'chainId is not a positive integer',
    ],
    ['no market', { ...SUPPLYING, market: undefined }, 'market is missing'],
    [
      'a maker with a wrong checksum',
      { ...RETURNING, maker: '0xAAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa' },
      'maker is not an address',
    ],
    [
      'a callback that is not an address',
      { ...SUPPLYING, callback: 'callback' },
      'callback is not an address',
    ],
    [
      'a market oracle that is not an address',
      { ...SUPPLYING, market: { ...MARKET, oracle: '0x01' } },
      'oracle is not an address',
    ],
    ['a zero maker', { ...RETURNING, maker: zeroAddress }, 'maker is the zero address'],
    ['a zero callback', { ...SUPPLYING, callback: zeroAddress }, 'callback is the zero address'],
    [
      'a market lltv that is not a bigint',
      { ...SUPPLYING, market: { ...MARKET, lltv: 860_000_000_000_000_000 } },
      'market lltv is not a uint256',
    ],
    [
      'a market lltv above uint256',
      { ...SUPPLYING, market: { ...MARKET, lltv: maxUint256 + 1n } },
      'market lltv is not a uint256',
    ],
  ])('refuses to be built with %s', (_, config, reason) => {
    expect(() => blueFundingValidator(config as BlueFundingConfig)).toThrow(reason);
  });

  it('refuses to be built for supply on a chain the address registry does not know', () => {
    expect(() => blueFundingValidator({ ...SUPPLYING, chainId: 999_999_999 })).toThrow(
      UnsupportedChainIdError,
    );
  });

  it('reads with the configuration it was built with, whatever the caller changes later', () => {
    const supplyConfig = { ...SUPPLYING, market: { ...MARKET } };
    const returnConfig = { ...RETURNING };
    const supplyBuilt = blueFundingValidator(supplyConfig);
    const returnBuilt = blueFundingValidator(returnConfig);
    Object.assign(supplyConfig, { signer: MAKER, chainId: 1, callback: SIGNER });
    Object.assign(supplyConfig.market, OTHER_MARKET, { loanToken: OTHER_TOKEN });
    Object.assign(returnConfig, { signer: MAKER, maker: SIGNER, loanToken: OTHER_TOKEN });
    expect(supplyBuilt.read(blue(supply()), undefined, CONTEXT)).toStrictEqual(NOTHING);
    expect(supplyBuilt.read(usdc(approve()), undefined, CONTEXT)).toStrictEqual(NOTHING);
    expect(returnBuilt.read(usdc(transfer()), undefined, CONTEXT)).toStrictEqual(NOTHING);
    expect(returnBuilt.read(usdc(transfer(SIGNER)), undefined, CONTEXT)).toStrictEqual({
      ok: false,
      reason: 'transfers to another recipient than the maker',
    });
  });

  it.each([
    ['calldata cut short', blue(supply().slice(0, -2) as Hex), 'calldata does not decode'],
    ['a supply with trailing calldata', blue(`${supply()}00`), 'calldata is not canonical'],
  ])('refuses %s', (_, payload, reason) => {
    expect(supplying.read(payload, undefined, CONTEXT)).toStrictEqual({ ok: false, reason });
  });

  it('treats every receipt as confirming, since funding promises no commitment', () => {
    expect(supplying.confirm(blue(supply()), [])).toBe(true);
    expect(returning.confirm(usdc(transfer()), [])).toBe(true);
  });
});
