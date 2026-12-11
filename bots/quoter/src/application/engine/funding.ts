import type { Hex } from 'viem';

import { BlueSharesMath } from '@morpho-org/morpho-sdk/utils';
import { maxUint256 } from 'viem';

import type { FundingValue, SignerCash } from './world';

/** The decision key, and intent-id key, of the signer's funding acts, which name no market. */
export const FUNDING_KEY = 'funding';

/** One funding transaction: approve Blue, supply to the callback's market, or return to the maker. */
export type FundingOperation = 'approve' | 'supply' | 'return';

/**
 * How the signer funds the callback. `signerIsMaker` holds a supply until every ledger entry an
 * earlier run left is retired: the signer's balance is then the maker's wallet, which a buy group
 * that run left may still draw on until its cancellation is final. The hold doesn't cover a
 * `V0_OFFER_GROUP_IDS` group, which is outside the ledger. `off` only reports the balance.
 */
export type FundingPolicy =
  | Readonly<{ mode: 'supply'; minimumSupplyAssets: bigint; signerIsMaker: boolean }>
  | Readonly<{ mode: 'return'; minimumReturnAssets: bigint }>
  | Readonly<{ mode: 'off' }>;

/** Why a usable read plans no funding act. */
export type FundingHold =
  | 'below-minimum'
  | 'nothing-to-return'
  | 'startup-pending'
  | 'zero-shares'
  | 'rounding-loss'
  | 'partial-allowance';

/**
 * One funding read or act, as its monitoring record reports it: `observed` or `unavailable` for a
 * read, and `applied`, `logged` in a dry run, or `failed` for an act that ended.
 */
export type FundingReport = Readonly<{
  mode: FundingPolicy['mode'];
  status: 'observed' | 'unavailable' | 'applied' | 'logged' | 'failed';
  operation?: FundingOperation;
  hold?: FundingHold;
  signerCashAssets?: bigint;
  minimumSupplyAssets?: bigint;
  minimumReturnAssets?: bigint;
  amountAssets?: bigint;
  errorName?: string;
  reason?: string;
  txHash?: Hex;
}>;

/** One fixed-amount funding call; `identity` is also the desire the act rests on. */
export type FundingAct = Readonly<{
  operation: FundingOperation;
  assets: bigint;
  identity: string;
}>;

/** The funding key's decision from one read: the call it wants made, if any, and its report. */
export type FundingDecision = Readonly<{
  desire?: string;
  act?: FundingAct;
  report: FundingReport;
}>;

/** A supply loses less than this share of its assets to Blue's rounding, in basis points. */
const MAX_ROUNDING_LOSS_BPS = 1n;
const BPS = 10_000n;

type Call =
  | Readonly<{ operation: FundingOperation; assets: bigint }>
  | Readonly<{ hold: FundingHold }>;

/**
 * A supply of the whole balance once it reaches the minimum, priced as Blue's `supply` rounds its
 * shares down from the totals accrued to the read; an approval first while Blue's allowance is zero.
 * An allowance above zero but below the balance holds, whatever the token, since some tokens, such as
 * USDT, refuse to raise a nonzero allowance.
 */
const supplyCall = (
  { cashBalance: assets, blue }: SignerCash & { blue: NonNullable<SignerCash['blue']> },
  policy: Extract<FundingPolicy, { mode: 'supply' }>,
  startupPending: boolean,
): Call => {
  if (assets < policy.minimumSupplyAssets) return { hold: 'below-minimum' };
  if (policy.signerIsMaker && startupPending) return { hold: 'startup-pending' };
  const { totalSupplyAssets, totalSupplyShares } = blue;
  const shares = BlueSharesMath.toShares(assets, totalSupplyAssets, totalSupplyShares, 'Down');
  if (shares === 0n) return { hold: 'zero-shares' };
  const worth = BlueSharesMath.toAssets(shares, totalSupplyAssets, totalSupplyShares, 'Down');
  if ((assets - worth) * BPS >= assets * MAX_ROUNDING_LOSS_BPS) return { hold: 'rounding-loss' };
  if (blue.allowance === 0n) return { operation: 'approve', assets: maxUint256 };
  if (blue.allowance < assets) return { hold: 'partial-allowance' };
  return { operation: 'supply', assets };
};

/** A transfer of the whole balance to the maker once it reaches the minimum. */
const returnCall = (assets: bigint, minimum: bigint): Call =>
  assets === 0n
    ? { hold: 'nothing-to-return' }
    : assets < minimum
      ? { hold: 'below-minimum' }
      : { operation: 'return', assets };

/**
 * The funding key's decision from one read of the signer: at most one fixed-amount call, which its
 * act rests on through `desire`, so a balance that moves before the call is signed refuses the act
 * and the next read decides afresh. Supply mode supplies the whole balance once it reaches the
 * minimum, and only while the supply mints a share and loses under 1 bp to rounding; return mode
 * transfers the whole balance to the maker once it reaches the return minimum.
 * @param value - The signer's cash at one block, and whether an earlier run's entry is unretired.
 * @param policy - The mode, its minimum, and for supplies whether the signer is the maker.
 * @returns The decision; a failed read, or a supply read without Blue's totals, decides nothing.
 */
export const decideFunding = (value: FundingValue, policy: FundingPolicy): FundingDecision => {
  const base = {
    mode: policy.mode,
    ...(policy.mode === 'supply' && { minimumSupplyAssets: policy.minimumSupplyAssets }),
    ...(policy.mode === 'return' && { minimumReturnAssets: policy.minimumReturnAssets }),
  };
  if (!value.cash.ok)
    return { report: { ...base, status: 'unavailable', errorName: value.cash.errorName } };
  const cash = value.cash.value;
  if (policy.mode === 'supply' && cash.blue === undefined)
    return { report: { ...base, status: 'unavailable', errorName: 'FundingReadError' } };
  const observed = { ...base, status: 'observed' as const, signerCashAssets: cash.cashBalance };
  if (policy.mode === 'off') return { report: observed };
  const call: Call =
    policy.mode === 'supply'
      ? supplyCall({ ...cash, blue: cash.blue! }, policy, value.startupPending)
      : returnCall(cash.cashBalance, policy.minimumReturnAssets);
  if ('hold' in call) return { report: { ...observed, hold: call.hold } };
  const { operation, assets } = call;
  const identity = `${operation}:${assets}`;
  return {
    desire: identity,
    act: { operation, assets, identity },
    report: { ...observed, operation, amountAssets: assets },
  };
};
