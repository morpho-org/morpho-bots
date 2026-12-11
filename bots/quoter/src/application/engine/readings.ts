import type { Hex } from 'viem';

import type { LadderMarketState, LadderQuoteSet } from '../../domain/ladder';
import type { LossFactorObservation } from '../../domain/loss-factor';
import type {
  BootstrapOffer,
  BootstrapPosition,
  BootstrapRate,
} from '../../domain/position-bootstrap';
import type { LadderGroupConsumption } from '../ladder/ladder-verbose';
import type { OperatorAdapterOperation } from '../monitoring/operator-error-name.utils';
import type { SetupCheckReport } from '../setup/setup-check.service';

/** A read that may have failed, kept as a value so a decision can tell which read failed. */
export type Read<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; errorName: string; adapterOperation?: OperatorAdapterOperation }>;

/** One ladder market's readings at one block. */
export type LadderReading = Readonly<{
  strategy: 'ladder';
  marketId: Hex;
  /** The block every reading was taken at. */
  block: number;
  guard: Read<LossFactorObservation>;
  /** Absent when the position read succeeded but the guard failed or halts lending. */
  active?: Read<{
    /** The live book: the newest publication's rungs at their remaining sizes. */
    quote?: LadderQuoteSet;
    consumption: readonly LadderGroupConsumption[];
    /**
     * What the ladder rests on: a running operation's target, else its last settled desire, which
     * is `intact` only while every group it funded is live and untaken and the ladder holds no other.
     */
    retained?: Readonly<{ quote: LadderQuoteSet; intact: boolean }>;
    /** A group of the ladder is being withdrawn outside an operation, so no replacement starts. */
    withdrawing?: true;
    /** An operation of the ladder runs, which a successor must supersede rather than leave parked. */
    running?: true;
  }>;
  market?: Read<LadderMarketState>;
}>;

/** With a callback, the maker's wallet balance and the parked position its buys are sized from. */
export type ParkedReport = Readonly<{
  cashBalanceAssets: bigint;
  parkedAssets: bigint;
  parkedLiquidityAssets: bigint;
}>;

/** One bootstrap market's position at one block. */
export type BootstrapReading = Readonly<{
  strategy: 'bootstrap';
  marketId: Hex;
  block: number;
  parked?: ParkedReport;
  position: Read<
    BootstrapPosition & {
      debt: bigint;
      lossFactor: LossFactorObservation;
      activeOffer?: BootstrapOffer;
      requiresReconciliation?: boolean;
    }
  >;
  /** Whether this run has seen the market reach its initial target; kept in process memory. */
  initialTargetCompleted: boolean;
}>;

/** One strategy market's reading from one world poll, discriminated by `strategy`. */
export type MarketReading = LadderReading | BootstrapReading;

/** A market's reference: read with every world read for a ladder, at its own cadence for bootstrap. */
export type ReferenceReading = Read<BootstrapRate>;

/** One setup monitoring report, and whether it ends the run; `cycleErrorName` names a cycle that threw. */
export type SetupReading = Readonly<{
  report: SetupCheckReport;
  halting: boolean;
  cycleErrorName?: string;
}>;

/**
 * The controller key of a strategy market. Its prefix is the workflow every intent id of the key
 * starts with, which attributes the kernel's groups to a strategy.
 * @param strategy - The strategy quoting the market.
 * @param marketId - The market id; case-insensitive.
 * @returns `<strategy>:<lowercased market id>`.
 */
export const marketKey = (strategy: 'ladder' | 'bootstrap', marketId: Hex) =>
  `${strategy}:${marketId.toLowerCase()}`;
