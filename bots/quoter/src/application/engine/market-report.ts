import type { Hex } from 'viem';

import { MarketUtils } from '@morpho-org/midnight-sdk';

import type {
  LadderDiagnostics,
  LadderMarketState,
  LadderQuoteSet,
  LadderWithdrawnSide,
} from '../../domain/ladder';
import type { LendHalt } from '../../domain/loss-factor';
import type { BootstrapDecisionDiagnostics } from '../../domain/position-bootstrap';
import type {
  LadderBookSideCrossingReport,
  LadderGroupConsumption,
} from '../ladder/ladder-verbose';
import type { OperatorAdapterOperation } from '../monitoring/operator-error-name.utils';
import type { Outcome } from './decision';
import type { ParkedReport } from './readings';
import type { RedemptionActPayload } from './redemption';

/**
 * A decision is only ever `observed`, `failed`, or `halted`; `applied` (or `logged`, in a dry run)
 * is reserved for an act the kernel settled.
 */
export type ReportStatus = 'observed' | 'applied' | 'logged' | 'failed' | 'halted';

/** What a market reports about itself, classified, as an act carries it until it settles. */
export type Classification = Readonly<
  {
    status: ReportStatus;
    action?: string;
    reason?: string;
    stage?: string;
    errorName?: string;
    adapterOperation?: OperatorAdapterOperation;
    invalidated?: boolean;
    strategyInvalidated?: boolean;
    withdrawnSides?: readonly LadderWithdrawnSide[];
    /** The act's condition, which a dry run reports since it signs nothing. */
    condition?: string;
    /** Router minimum offer size in raw loan assets, for a `below-minimum-offer` withholding. */
    minimumAssets?: string;
    /** Credit units a redemption withdraws at par. */
    redeemedUnits?: bigint;
    /** The member market a shared ladder's failure came from; `marketId` stays the budget unit. */
    failedMarketId?: Hex;
    /** The member with the least room for new buys, which sets a shared budget, and that room. */
    bindingMarketId?: Hex;
    bindingCapacityAssets?: bigint;
  } & Partial<LendHalt>
>;

type RateBounds = Readonly<{ minimumRateBps: bigint; maximumRateBps: bigint }>;

/** What a ladder market observed and derived, for its monitoring records. */
export type LadderFacts = Readonly<{
  bounds: RateBounds;
  referenceRateBps?: bigint;
  targetRateBps?: bigint;
  market?: LadderMarketState;
  activeQuote?: LadderQuoteSet;
  groupConsumption?: readonly LadderGroupConsumption[];
  diagnostics?: LadderDiagnostics;
  bookCrossing?: Readonly<Record<'lower' | 'higher', LadderBookSideCrossingReport>>;
}>;

/** What a bootstrap market observed and derived, for its monitoring records. */
export type BootstrapFacts = Readonly<{
  bounds: RateBounds;
  creditTargetAssets: bigint;
  creditAssets?: bigint;
  parked?: ParkedReport;
  referenceRateBps?: bigint;
  targetRateBps?: bigint;
  diagnostics?: BootstrapDecisionDiagnostics;
}>;

/** The operation of one transaction an act included. */
export type SettledTransaction = Readonly<{
  operation: 'cancel' | 'ratify' | 'publish' | 'redeem';
  txHash: Hex;
}>;

/** One market's report: from its decision, or from the outcome of its act. */
export type MarketReport = Classification &
  Readonly<{
    marketId: Hex;
    transactions?: readonly SettledTransaction[];
    /**
     * A shared lend budget's desk key and members; `marketId` is then its first member, or the member
     * a redemption withdraws from.
     */
    deskId?: string;
    marketIds?: readonly Hex[];
    /** A shared lend budget's facts and lend halts per member, reported as each market's own. */
    memberFacts?: Readonly<Record<Hex, LadderFacts>>;
    memberHalts?: Readonly<Record<Hex, LendHalt>>;
    memberWithdrawnSides?: Readonly<Record<Hex, readonly LadderWithdrawnSide[]>>;
  }> &
  (
    | Readonly<{ workflow: 'ladder'; facts?: LadderFacts }>
    | Readonly<{ workflow: 'bootstrap'; facts?: BootstrapFacts }>
  );

/** The strategy a market report belongs to: `ladder` or `bootstrap`. */
export type Workflow = MarketReport['workflow'];

/** Who a controller key reports as: its market, or a shared desk's first member and members. */
export type ReportIdentity = Readonly<
  Pick<MarketReport, 'workflow' | 'marketId' | 'deskId' | 'marketIds'>
>;

/**
 * Who an ordinary market's controller key reports as.
 * @param key - A `<workflow>:<market id>` controller key.
 * @returns Its workflow and market.
 */
export const marketIdentity = (key: string): ReportIdentity => {
  const [workflow, marketId] = key.split(':') as [Workflow, Hex];
  return { workflow, marketId };
};

/**
 * The report of a decision that sends an act: the act is only queued until it settles, unless the
 * decision already failed, which stays a failure.
 * @param detail - The decision's own classification.
 * @param acts - Whether the decision sends an act.
 * @returns `queued` for a sending decision that did not fail, else `detail` unchanged.
 */
export const decisionClassification = (detail: Classification, acts: boolean): Classification =>
  acts && detail.status !== 'failed' ? { ...detail, status: 'observed', action: 'queued' } : detail;

/**
 * A market whose readings are unavailable, as a failed world read or a fail-closed withdrawal.
 * @param identity - Who the market reports as; its strategy picks the failed stage.
 * @param errorName - Operator-safe error name; never a message or response body.
 * @returns A failed, invalidated report.
 */
export const unavailableReport = (identity: ReportIdentity, errorName: string): MarketReport => ({
  ...identity,
  status: 'failed',
  stage: identity.workflow === 'ladder' ? 'market-read' : 'position-read',
  invalidated: true,
  errorName,
});

/**
 * The operation of each transaction an act included, from its planned step: a replacement's plan is
 * its cancellation, if any, then the publication's ratification and publication, and a redemption's
 * is its withdrawal, as `quoterSteps` builds them.
 */
const settledTransactions = (outcome: Outcome): readonly SettledTransaction[] => {
  const cancels = ((outcome.payload as { cancel?: readonly string[] }).cancel?.length ?? 0) > 0;
  const publication = cancels ? 1 : 0;
  return outcome.transactions.map((transaction) => ({
    operation:
      outcome.kind === 'redeem'
        ? 'redeem'
        : outcome.kind !== 'replace' || transaction.step < publication
          ? 'cancel'
          : transaction.step === publication
            ? 'ratify'
            : 'publish',
    txHash: transaction.hash as Hex,
  }));
};

/** The action of an act whose market superseded it, which never speaks for the market. */
export const SUPERSEDED = 'superseded';

/**
 * The reason of a desk's withdrawal while another desk's book write runs. Waiting on the book is no
 * failure, so once settled it neither charges nor clears its market's failure budget.
 */
export const BOOK_BUSY = 'book-busy';

/**
 * The report of an ended act. A settled act reports what its payload carried, as applied (logged
 * in a dry run) unless it withdrew a failed market. One that did not settle failed at `act`, or at
 * `redeem` for a redemption, which leaves no quote stale, since another lender may withdraw first;
 * unless its market superseded it, which is only observed. A redemption names the market it
 * withdraws from, which on a shared desk is one member.
 * @param outcome - The ended act's outcome from the kernel.
 * @param market - The act's workflow, market, and whether the run is dry.
 * @param current - The market's current decision report, whose facts describe it after the act.
 * @returns The market report for the ended act.
 */
export const outcomeReport = (
  outcome: Outcome,
  market: ReportIdentity & Readonly<{ dry: boolean }>,
  current: MarketReport | undefined,
): MarketReport => {
  const transactions = settledTransactions(outcome);
  const { dry: _, ...identity } = market;
  const base = {
    ...identity,
    ...(outcome.kind === 'redeem' && {
      marketId: MarketUtils.toId((outcome.payload as unknown as RedemptionActPayload).params),
    }),
    ...(current?.facts ? { facts: current.facts } : {}),
    ...(current?.memberFacts ? { memberFacts: current.memberFacts } : {}),
    ...(current?.memberHalts ? { memberHalts: current.memberHalts } : {}),
    ...(current?.memberWithdrawnSides
      ? { memberWithdrawnSides: current.memberWithdrawnSides }
      : {}),
    ...(transactions.length > 0 ? { transactions } : {}),
  } as Pick<
    MarketReport,
    | 'workflow'
    | 'marketId'
    | 'facts'
    | 'memberFacts'
    | 'memberHalts'
    | 'memberWithdrawnSides'
    | 'transactions'
  >;
  if (outcome.notice !== 'settled' && outcome.supersededBy !== undefined)
    return {
      ...base,
      status: 'observed',
      action: SUPERSEDED,
      reason: outcome.notice,
    } as MarketReport;
  if (outcome.notice !== 'settled')
    return {
      ...base,
      status: 'failed',
      stage: outcome.kind === 'redeem' ? 'redeem' : 'act',
      invalidated: false,
      errorName: 'KernelPlanError',
      reason: outcome.notice,
    } as MarketReport;
  const carried = (outcome.payload as unknown as { report: Classification }).report;
  const status = carried.status === 'failed' ? 'failed' : market.dry ? 'logged' : 'applied';
  return { ...carried, ...base, status } as MarketReport;
};
