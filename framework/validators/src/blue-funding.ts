import type { InputMarketParams } from '@morpho-org/blue-sdk';
import type { ValidatorReading, Validator } from '@repo/kernel';
import type { Address, Hex } from 'viem';

import { MarketUtils } from '@morpho-org/blue-sdk';
import { blueAbi } from '@morpho-org/blue-sdk-viem';
import { getChainAddress } from '@morpho-org/morpho-ts';
import { erc20Abi, isAddress, isAddressEqual, maxUint256, zeroAddress } from 'viem';

import { decodeExact } from './decode-exact';
import { InvalidValidatorConfigError, UnreadableCallError as Unreadable } from './errors';

/**
 * What the signer's funding may do. `supply`: approve Blue on the market's loan token, and supply to
 * the market for the callback. `return`: only transfer the loan token to the maker.
 */
export type BlueFundingConfig = Readonly<
  { chainId: number; signer: Address } & (
    | { mode: 'supply'; callback: Address; market: InputMarketParams }
    | { mode: 'return'; maker: Address; loanToken: Address }
  )
>;

type Policy = Readonly<{
  targets: readonly Address[];
  readCall: (to: string, data: Hex) => ValidatorReading;
}>;

const NOTHING: ValidatorReading = {
  ok: true,
  creates: [],
  exposes: [],
  carries: [],
  retires: [],
  consumes: {},
};

const refuse = (reason: string): ValidatorReading => ({ ok: false, reason });

const same = (a: string, b: Address) => isAddress(a, { strict: false }) && isAddressEqual(a, b);

/** Why `config` names no exact funding policy, if it does not. An idle Market's zero addresses are valid. */
const configFault = (config: BlueFundingConfig) => {
  if (config.mode !== 'supply' && config.mode !== 'return')
    return 'mode is neither supply nor return';
  if (!Number.isSafeInteger(config.chainId) || config.chainId <= 0)
    return 'chainId is not a positive integer';
  if (config.mode === 'supply' && (typeof config.market !== 'object' || config.market === null))
    return 'market is missing';
  const accounts: Record<string, unknown> =
    config.mode === 'supply'
      ? { signer: config.signer, callback: config.callback, loanToken: config.market.loanToken }
      : { signer: config.signer, maker: config.maker, loanToken: config.loanToken };
  const market: Record<string, unknown> =
    config.mode === 'supply'
      ? {
          collateralToken: config.market.collateralToken,
          oracle: config.market.oracle,
          irm: config.market.irm,
        }
      : {};
  const malformed = Object.entries({ ...accounts, ...market }).find(
    ([, value]) => typeof value !== 'string' || !isAddress(value),
  );
  if (malformed) return `${malformed[0]} is not an address`;
  const zero = Object.entries(accounts).find(([, value]) => value === zeroAddress);
  if (zero) return `${zero[0]} is the zero address`;
  if (config.mode === 'supply') {
    const { lltv } = config.market;
    if (typeof lltv !== 'bigint' || lltv < 0n || lltv > maxUint256)
      return 'market lltv is not a uint256';
  }
  return undefined;
};

/** Outside return mode: Blue's `supply` by assets for the callback, or the loan token's `approve` of Blue. */
const supplying = ({
  chainId,
  callback,
  market: configured,
}: Extract<BlueFundingConfig, { mode: 'supply' }>): Policy => {
  const morpho = getChainAddress(chainId, 'morpho');
  if (!morpho || !isAddress(morpho) || morpho === zeroAddress)
    throw new InvalidValidatorConfigError(`no Blue address for chain ${chainId}`);
  const marketId = MarketUtils.getMarketId(configured);
  return {
    targets: [morpho, configured.loanToken],
    readCall: (to, data) => {
      if (same(to, morpho)) {
        const call = decodeExact(blueAbi, data);
        if (call.functionName !== 'supply') return refuse('only supply is allowed on Blue');
        const [market, assets, shares, onBehalf, callbackData] = call.args;
        if (MarketUtils.getMarketId(market) !== marketId)
          return refuse('supplies to another market');
        if (shares !== 0n) return refuse('supplies by shares');
        if (assets === 0n) return refuse('supplies nothing');
        if (!isAddressEqual(onBehalf, callback))
          return refuse('supplies on behalf of another account than the callback');
        if (callbackData !== '0x') return refuse('supplies with callback data');
        return NOTHING;
      }
      const call = decodeExact(erc20Abi, data);
      if (call.functionName !== 'approve')
        return refuse('only approve is allowed on the loan token outside return mode');
      const [spender, amount] = call.args;
      if (!isAddressEqual(spender, morpho)) return refuse('approves another spender than Blue');
      if (amount !== maxUint256) return refuse('approves less than the maximum');
      return NOTHING;
    },
  };
};

/** In return mode: only the loan token's `transfer` to the maker. */
const returning = ({
  loanToken,
  maker,
}: Extract<BlueFundingConfig, { mode: 'return' }>): Policy => ({
  targets: [loanToken],
  readCall: (_to, data) => {
    const call = decodeExact(erc20Abi, data);
    if (call.functionName !== 'transfer') return refuse('return mode only transfers to the maker');
    const [recipient, amount] = call.args;
    if (!isAddressEqual(recipient, maker))
      return refuse('transfers to another recipient than the maker');
    if (amount === 0n) return refuse('transfers nothing');
    return NOTHING;
  },
});

/**
 * Claims the signer's funding calls and reads each allowed one as committing and consuming nothing:
 * outside return mode, approving Blue for the maximum on the market's loan token and supplying by
 * assets to the configured market for the callback; in return mode, only transferring the loan token
 * to the maker. Each call moves only the signer's own tokens, and none withdraws from Blue
 * (`SPEC.md`). It keeps the values `config` holds when built, so a later change to it has no effect.
 * @throws `InvalidValidatorConfigError` when the mode is unknown, the chain ID is not a positive
 * integer, the market is missing, an address is malformed or one that receives or holds funds is
 * zero, the lltv is not a uint256, or the chain has no Blue address; `UnsupportedChainIdError`
 * from `@morpho-org/morpho-ts` in supply mode on a chain its registry does not know.
 */
export const blueFundingValidator = (config: BlueFundingConfig): Validator => {
  const fault = configFault(config);
  if (fault) throw new InvalidValidatorConfigError(fault);
  const { chainId, signer } = config;
  const { targets, readCall } = config.mode === 'supply' ? supplying(config) : returning(config);
  const claimed = (to: string) => targets.some((target) => same(to, target));
  return {
    id: 'blue-funding',
    version: 1,
    claims: (payload) => payload.kind === 'tx' && claimed(payload.to),
    read: (payload, witness, context) => {
      if (payload.kind !== 'tx') return refuse('only transactions are read');
      if (!claimed(payload.to)) return refuse('unrecognized target');
      if (payload.value !== 0n) return refuse('a funding call carries no value');
      if (witness !== undefined) return refuse('a funding call takes no witness');
      if (context.chainId !== chainId) return refuse('the kernel is on another chain');
      if (!same(context.account, signer)) return refuse('the account is not the configured signer');
      try {
        return readCall(payload.to, (payload.data as Hex).toLowerCase() as Hex);
      } catch (error) {
        return refuse(error instanceof Unreadable ? error.message : 'calldata does not decode');
      }
    },
    confirm: () => true,
  };
};
