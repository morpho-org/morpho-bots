import type {
  LadderDiagnostics,
  LadderMarketState,
  LadderQuoteSet,
  LadderWithdrawnSide,
  ValidLadderConfig,
} from '../../domain/ladder';
import type { ComponentTarget } from '../../infrastructure/ladder/ladder-group-ownership.utils';
import type { LadderPreparation } from '../../infrastructure/ladder/production-ladder';
import type { LadderBookSideCrossingReport } from '../ladder/ladder-verbose';
import type { Act, Decision, LiveView, Observed, Prepared } from './decision';
import type { Classification, LadderFacts, MarketReport } from './market-report';
import type { LadderReading, Read, ReferenceReading } from './readings';

import {
  effectiveLadderPremiumBps,
  generateLadderWithDiagnostics,
  shouldRecenter,
} from '../../domain/ladder';
import { lendHalt } from '../../domain/loss-factor';
import { marketObservationMatured } from '../../domain/market-maturity';
import { LADDER_COMPONENT } from '../../infrastructure/ladder/ladder-group-ownership.utils';
import { operatorErrorName } from '../monitoring/operator-error-name.utils';
import { decisionClassification } from './market-report';

const SIDES = ['lower', 'higher'] as const;

/** A kernel commitment the quoter holds, as its decisions read it. */
type LiveGroup = Readonly<{ groupId: string; buy: boolean }>;

/** Per side, the block timestamp of the last settled replacement that saw a clearable crossing. */
export type LadderCrossings = Readonly<{ lower?: bigint; higher?: bigint }>;

/** Why a ladder replacement runs, as its `cycle.completed` report names it. */
type LadderReason = 'publish' | 'recenter' | 'resize' | 'book-crossed';

/** What a ladder act carries: the plan's data and the outcome to report once it settles. */
export type LadderActPayload =
  | Readonly<{ cancel: readonly string[]; target?: ComponentTarget; report: Classification }>
  | Readonly<{
      cancel: readonly string[];
      target: ComponentTarget;
      publication: NonNullable<LadderPreparation['publication']>;
      reconciliation: LadderPreparation['reconciliation'];
      report: Classification;
    }>;

/** What the ladder prepare need returns: the preparation, or a sanitized failure. */
export type LadderPrepareAnswer = Read<LadderPreparation>;

/**
 * A ladder quote's semantic identity: every publication-relevant domain value, as one string.
 * @param quote - Desired ladder quote set.
 * @returns A stable key; equal keys mean the resting quote needs no replacement.
 */
export const ladderIdentity = (quote: LadderQuoteSet) =>
  [
    'ladder',
    quote.marketId.toLowerCase(),
    quote.centerRateBps,
    quote.referenceObservationId ?? '',
    quote.groupMode,
    quote.debtCapable === true,
    ...SIDES.map((side) =>
      quote[side].map((rung) => `${rung.index}@${rung.rateBps}x${rung.assets}`).join(','),
    ),
  ].join('|');

type DecisionWithDetail = Decision & Readonly<{ detail: Classification }>;

/** Whether a group of the ladder is being withdrawn while no operation runs for it. */
const withdrawingOutside = (reading: LadderReading) =>
  reading.active?.ok === true && reading.active.value.withdrawing === true;

type LadderInput = Readonly<{
  config: ValidLadderConfig;
  reading: LadderReading;
  reference: Observed<ReferenceReading>;
  view: LiveView;
  crossings: LadderCrossings;
  prepare: Prepared<LadderPrepareAnswer>;
}>;

const liveOf = (view: LiveView) =>
  view.live.map((commitment) => ({ id: commitment.id, ...(commitment.detail as LiveGroup) }));

const cancel = (
  ids: readonly string[],
  condition: string,
  { report, target }: { report: Classification; target?: ComponentTarget },
): Act => ({
  kind: 'cancel',
  identity: `cancel:${ids.join(',')}`,
  payload: { cancel: [...ids], ...(target && { target }), report },
  condition,
});

/** The one component an ordinary ladder replaces, desiring `desired`. */
const targetOf = (desired: LadderQuoteSet): ComponentTarget => ({ [LADDER_COMPONENT]: [desired] });

/** A target's result, settled with nothing to cancel or publish. */
const emptyResult = (target: ComponentTarget) =>
  Object.fromEntries(
    Object.entries(target).map(([componentId, desired]) => [componentId, { desired, funded: [] }]),
  );

/**
 * The prepare need's request: asked only while the decision would replace the ladder. Its answer is
 * used only with the world read it was asked from, so a preparation is never reused across one of
 * our own acts.
 */
const ladderPrepareParams = (input: {
  reading: LadderReading;
  desired?: LadderQuoteSet;
  reason?: LadderReason;
  bookCrossedSides?: readonly ('lower' | 'higher')[];
}) =>
  input.desired && input.reason
    ? {
        marketId: input.reading.marketId,
        desired: input.desired,
        reason: input.reason,
        ...(input.bookCrossedSides ? { bookCrossedSides: [...input.bookCrossedSides] } : {}),
        block: input.reading.block,
      }
    : undefined;

type Generated = Readonly<{
  targetRateBps: bigint;
  diagnostics: LadderDiagnostics;
  desired: LadderQuoteSet;
  publication?: LadderQuoteSet;
  reason: LadderReason | 'rest';
  bookCrossedSides: readonly ('lower' | 'higher')[];
  snapshotWithdrawnSides: readonly LadderWithdrawnSide[];
  bookCrossing?: Readonly<Record<'lower' | 'higher', LadderBookSideCrossingReport>>;
}>;

/**
 * The pre-decision crossing per side, marking a side its cooldown still throttles. A side with no
 * recorded replacement, or an observation without a block timestamp, has elapsed: the throttle only
 * suppresses on positive evidence that it is too soon.
 */
const crossingReport = (
  config: ValidLadderConfig,
  market: LadderMarketState,
  crossings: LadderCrossings,
) => {
  const crossing = market.bookCrossing;
  if (!crossing) return undefined;
  const report = (side: (typeof SIDES)[number]): LadderBookSideCrossingReport => {
    const previous = crossings[side];
    const elapsed =
      previous === undefined ||
      market.observedTimestamp === undefined ||
      market.observedTimestamp - previous >= BigInt(config.bookCrossedCooldownSeconds);
    return {
      ...crossing[side],
      suppressed: crossing[side].crossed && crossing[side].clearable && !elapsed,
    };
  };
  return { lower: report('lower'), higher: report('higher') };
};

const reasonOf = (input: {
  active?: LadderQuoteSet;
  intact: boolean;
  desired: LadderQuoteSet;
  recenter: boolean;
  publication?: LadderQuoteSet;
  snapshotWithdrawnSides: readonly LadderWithdrawnSide[];
}): Generated['reason'] => {
  if (!input.active)
    return !input.publication && input.snapshotWithdrawnSides.length === 0 ? 'rest' : 'publish';
  if (input.intact && ladderIdentity(input.active) === ladderIdentity(input.desired)) return 'rest';
  return input.recenter ? 'recenter' : 'resize';
};

/**
 * Generates one market's desired quote and decision kind: retained center inside the movement
 * tolerance, fresh sizes, snapshot-withdrawn sides, and the `book-crossed` upgrade of a resting
 * ladder.
 * @throws `LadderConfigurationError` and generation errors, which halt the bot.
 */
const generateLadderDecision = (input: {
  config: ValidLadderConfig;
  reading: LadderReading;
  reference: ReferenceReading & { ok: true };
  crossings: LadderCrossings;
}): Generated => {
  const { config, reading, crossings } = input;
  const market = (reading.market as Read<NonNullable<LadderReading['market']>> & { ok: true })
    .value as NonNullable<Extract<LadderReading['market'], { ok: true }>>['value'];
  const retained = (reading.active as Extract<LadderReading['active'], { ok: true }>).value
    .retained;
  const active = retained?.quote;
  const { rateBps: referenceRateBps, observationId, secondsToMaturity } = input.reference.value;
  const targetRateBps = referenceRateBps + effectiveLadderPremiumBps(config, secondsToMaturity);
  const recenter = active
    ? shouldRecenter(active.centerRateBps, targetRateBps, config.movementToleranceBps)
    : true;
  const maturity = secondsToMaturity === undefined ? {} : { secondsToMaturity };
  const generation = generateLadderWithDiagnostics({
    config,
    referenceRateBps,
    capacities: market,
    ...(active && !recenter ? { retainedCenterRateBps: active.centerRateBps } : {}),
    ...maturity,
  });
  const generated = generation.quote;
  const snapshotWithdrawnSides = SIDES.filter(
    (side) => market.withdrawnSides?.includes(side) && generated[side].length > 0,
  );
  const desired: LadderQuoteSet = {
    ...generated,
    ...(snapshotWithdrawnSides.includes('lower') ? { lower: [] } : {}),
    ...(snapshotWithdrawnSides.includes('higher') ? { higher: [] } : {}),
    referenceObservationId: observationId,
  };
  const publication =
    desired.lower.length === 0 && desired.higher.length === 0 ? undefined : desired;
  let reason = reasonOf({
    active,
    intact: retained?.intact === true,
    desired,
    recenter,
    publication,
    snapshotWithdrawnSides,
  });

  const bookCrossing = crossingReport(config, market, crossings);
  const bookCrossedSides = bookCrossing
    ? SIDES.filter(
        (side) =>
          bookCrossing[side].crossed &&
          bookCrossing[side].clearable &&
          !bookCrossing[side].suppressed,
      )
    : [];
  if (reason === 'rest' && active && publication && bookCrossedSides.length > 0)
    reason = 'book-crossed';
  return {
    targetRateBps,
    diagnostics: generation.diagnostics,
    desired,
    ...(publication ? { publication } : {}),
    reason,
    bookCrossedSides,
    snapshotWithdrawnSides,
    ...(bookCrossing ? { bookCrossing: bookCrossing } : {}),
  };
};

const withdrawnField = (sides: readonly LadderWithdrawnSide[]) =>
  sides.length === 0 ? {} : { withdrawnSides: [...sides] };

type Context = Readonly<{
  ids: readonly string[];
  /** An operation of the ladder runs. */
  running: boolean;
  buys: readonly string[];
  sells: readonly string[];
  at: (decision: DecisionWithDetail) => DecisionWithDetail;
}>;

const halted = (
  c: Context,
  stage: string,
  { reason, error }: { reason: string; error: { errorName: string } },
) =>
  c.at({
    keep: c.ids,
    steady: false,
    halt: reason,
    detail: { status: 'halted', stage, errorName: error.errorName, strategyInvalidated: true },
  });

/** Cancels `ids` when any is live; otherwise the market rests with what it reports. */
const withdrawing = (
  c: Context,
  ids: readonly string[],
  {
    condition,
    report,
    rest,
    idle = report,
  }: {
    condition: string;
    report: Classification;
    rest: Partial<Omit<DecisionWithDetail, 'detail'>> & { keep: readonly string[] };
    idle?: Classification;
  },
) =>
  ids.length > 0
    ? c.at({ ...rest, act: cancel(ids, condition, { report }), steady: false, detail: report })
    : c.at({ ...rest, steady: true, detail: idle });

/**
 * Settles `target` with nothing published: cancels `ids` when any is live, or supersedes a running
 * operation, and is accepted once that settles; with neither it is accepted at once. Nothing
 * leaves `keep` until then.
 */
const emptied = (
  c: Context,
  target: ComponentTarget,
  { condition, report, desire }: { condition: string; report: Classification; desire: string },
) =>
  c.ids.length > 0 || c.running
    ? c.at({
        keep: c.ids,
        desire,
        act: cancel(c.ids, condition, { report, target }),
        steady: false,
        detail: report,
      })
    : c.at({ keep: c.ids, desire, accept: emptyResult(target), steady: true, detail: report });

/**
 * The lending guard: a halted or unreadable guard cancels only the market's buys; a guard that failed
 * with its market's position read leaves the whole market to the failed market read.
 */
const guarded = (c: Context, reading: LadderReading) => {
  if (!reading.guard.ok && reading.market?.ok === false) return undefined;
  if (!reading.guard.ok) {
    const report: Classification = {
      status: 'failed',
      stage: 'guard-read',
      invalidated: true,
      errorName: reading.guard.errorName,
      ...(reading.guard.adapterOperation
        ? { adapterOperation: reading.guard.adapterOperation }
        : {}),
    };
    return withdrawing(c, c.buys, {
      condition: 'guard-read-failed',
      report,
      rest: { keep: c.sells },
    });
  }
  const lend = lendHalt(reading.guard.value);
  if (!lend) return undefined;
  const report: Classification = {
    status: 'applied',
    action: 'lend-halted',
    reason: 'loss-factor-mismatch',
    ...lend,
  };
  return withdrawing(c, c.buys, {
    condition: 'loss-factor-mismatch',
    report,
    rest: { keep: c.sells },
    idle: {
      ...report,
      status: 'observed',
    },
  });
};

/** The active quote, the market read, maturity, and the reference, before anything is generated. */
const observed = (c: Context, input: LadderInput) => {
  const { reading } = input;
  if (!reading.active?.ok)
    return halted(c, 'decision', {
      reason: 'ladder-decision-failed',
      error: reading.active ?? { errorName: 'UnknownError' },
    });
  if (!reading.market?.ok) {
    const report: Classification = {
      status: 'failed',
      stage: 'market-read',
      invalidated: c.ids.length > 0,
      errorName: reading.market?.errorName ?? 'UnknownError',
    };
    return withdrawing(c, c.ids, { condition: 'market-read-failed', report, rest: { keep: [] } });
  }
  if (marketObservationMatured(reading.market.value))
    return withdrawing(c, c.ids, {
      condition: 'market-matured',
      report: { status: 'applied', action: 'matured' },
      rest: { keep: [] },
      idle: {
        status: 'observed',
        action: 'matured',
      },
    });
  // A reference not yet read waits; only a failed or stale one halts.
  if (input.reference.status === 'unobserved')
    return c.at({ keep: c.ids, steady: false, detail: { status: 'observed', action: 'rest' } });
  if (input.reference.status === 'ready' && !input.reference.value.ok)
    return halted(c, 'reference-read', {
      reason: 'reference-read-failed',
      error: input.reference.value,
    });
  if (input.reference.status === 'failed')
    return halted(c, 'reference-read', {
      reason: 'reference-read-failed',
      error: {
        errorName: input.reference.failure.code,
      },
    });
  return undefined;
};

/**
 * A prepared replacement: one act cancels the live groups and publishes the prepared tree, and the
 * kernel holds the publication until a decision after the cancellation still desires it.
 */
const replacing = (
  c: Context,
  generated: Generated & { reason: LadderReason },
  { desire, prepare }: { desire: string; prepare: LadderInput['prepare'] },
) => {
  const withdrawn = withdrawnField(generated.snapshotWithdrawnSides);
  if (prepare.status === 'pending' || prepare.status === 'unrequested')
    return c.at({
      keep: c.ids,
      desire,
      steady: false,
      detail: { status: 'observed', action: 'preparing' },
    });
  if (prepare.status !== 'ready' || !prepare.value.ok) {
    const failure = prepare.status === 'ready' && !prepare.value.ok ? prepare.value : undefined;
    return c.at({
      keep: c.ids,
      desire,
      steady: true,
      detail: {
        status: 'failed',
        stage: 'reconcile',
        invalidated: false,
        errorName: failure?.errorName ?? `Prepare${prepare.status}`,
        ...(failure?.adapterOperation ? { adapterOperation: failure.adapterOperation } : {}),
        ...withdrawn,
      },
    });
  }
  const prepared = prepare.value.value;
  if (!prepared.reconciliation.applied)
    return c.at({
      keep: c.ids,
      desire,
      steady: true,
      detail: { status: 'observed', action: 'rest', ...withdrawn },
    });
  const withdrawnSides = [
    ...new Set([...generated.snapshotWithdrawnSides, ...(prepared.withdrawnSides ?? [])]),
  ];
  if (!prepared.publication)
    return emptied(c, targetOf(generated.desired), {
      condition: generated.reason,
      report: {
        status: c.ids.length > 0 ? 'applied' : 'observed',
        action: 'publication-withdrawn',
        reason: generated.reason,
        withdrawnSides,
      },
      desire,
    });
  const report: Classification = {
    status: 'applied',
    action: generated.reason === 'publish' ? 'publish' : 'replace',
    reason: generated.reason,
    ...withdrawnField(withdrawnSides),
  };
  return c.at({
    keep: c.ids,
    desire,
    act: {
      kind: 'replace',
      identity: desire,
      payload: {
        cancel: c.ids,
        target: targetOf(generated.desired),
        publication: prepared.publication,
        reconciliation: prepared.reconciliation,
        report,
      } as never,
      condition: `${generated.reason}: ${ladderIdentity(prepared.publication.quote)}`,
    },
    steady: false,
    detail: report,
  });
};

/** What a ladder market observed and derived, from its decision's inputs. */
const ladderFacts = (input: LadderInput, generated: Generated | undefined): LadderFacts => {
  const { config, reading } = input;
  const market = reading.market?.ok ? reading.market.value : undefined;
  const active = reading.active?.ok ? reading.active.value : undefined;
  const reference =
    input.reference.status === 'ready' && input.reference.value.ok
      ? input.reference.value.value
      : undefined;
  const bookCrossing = market && crossingReport(config, market, input.crossings);
  return {
    bounds: { minimumRateBps: config.minimumRateBps, maximumRateBps: config.maximumRateBps },
    ...(reference ? { referenceRateBps: reference.rateBps } : {}),
    ...(generated
      ? { targetRateBps: generated.targetRateBps, diagnostics: generated.diagnostics }
      : {}),
    ...(market ? { market } : {}),
    ...(active?.quote ? { activeQuote: active.quote } : {}),
    ...(active ? { groupConsumption: active.consumption } : {}),
    ...(bookCrossing ? { bookCrossing } : {}),
  };
};

/**
 * One ladder market's decision, checked in order: the lending guard, the active quote,
 * the market read, maturity, the reference, then generation. A replacement is prepared against
 * the complete book before anything is cancelled.
 * @param input - The market's reading, config, reference, crossings, live view, and prepared answer.
 * @returns The decision with its act, if any, and the market report detail.
 */
export const decideLadder = (input: LadderInput): Decision & Readonly<{ detail: MarketReport }> => {
  const derived: { generated?: Generated } = {};
  const decision = decide(input, derived);
  return {
    ...decision,
    detail: {
      workflow: 'ladder',
      marketId: input.reading.marketId,
      ...decisionClassification(decision.detail, decision.act !== undefined),
      facts: ladderFacts(input, derived.generated),
    },
  };
};

const decide = (input: LadderInput, derived: { generated?: Generated }): DecisionWithDetail => {
  const { reading } = input;
  const live = liveOf(input.view);
  const atBlock = (decision: DecisionWithDetail): DecisionWithDetail => decision;
  const c: Context = {
    ids: live.map((group) => group.id),
    running: reading.active?.ok === true && reading.active.value.running === true,
    buys: live.filter((group) => group.buy).map((group) => group.id),
    sells: live.filter((group) => !group.buy).map((group) => group.id),
    at: atBlock,
  };
  const early = guarded(c, reading) ?? observed(c, input);
  if (early) return early;
  const reference = (input.reference as Extract<Observed<ReferenceReading>, { status: 'ready' }>)
    .value as Extract<ReferenceReading, { ok: true }>;

  let generated: Generated;
  try {
    generated = generateLadderDecision({
      config: input.config,
      reading,
      reference,
      crossings: input.crossings,
    });
  } catch (error) {
    return halted(c, 'decision', {
      reason: 'ladder-decision-failed',
      error: { errorName: operatorErrorName(error) },
    });
  }
  derived.generated = generated;
  const desire = ladderIdentity(generated.desired);
  const withdrawn = withdrawnField(generated.snapshotWithdrawnSides);
  if (generated.reason === 'rest')
    return c.at({
      keep: c.ids,
      desire,
      steady: true,
      detail: { status: 'observed', action: 'rest', ...withdrawn },
    });
  if (!generated.publication)
    return emptied(c, targetOf(generated.desired), {
      condition: generated.reason,
      report: {
        status: c.ids.length > 0 ? 'applied' : 'observed',
        action: generated.snapshotWithdrawnSides.length > 0 ? 'publication-withdrawn' : 'replace',
        reason: generated.reason,
        ...withdrawn,
      },
      desire,
    });
  if (withdrawingOutside(reading))
    return c.at({
      keep: c.ids,
      desire,
      steady: false,
      detail: { status: 'observed', action: 'withdrawing', ...withdrawn },
    });
  return replacing(
    c,
    { ...generated, reason: generated.reason },
    { desire, prepare: input.prepare },
  );
};

/**
 * What a ladder act's prepare need asks for, recovered from the decision inputs.
 * @param input - The decision inputs without the prepared answer.
 * @returns The prepare parameters, or `undefined` when nothing is published or a check fails.
 */
export const ladderPrepareRequest = (input: Omit<LadderInput, 'prepare'>) => {
  const { reading } = input;
  if (!reading.guard.ok || lendHalt(reading.guard.value)) return undefined;
  if (!reading.active?.ok || !reading.market?.ok) return undefined;
  if (marketObservationMatured(reading.market.value)) return undefined;
  if (input.reference.status !== 'ready' || !input.reference.value.ok) return undefined;
  try {
    const generated = generateLadderDecision({
      config: input.config,
      reading,
      reference: input.reference.value,
      crossings: input.crossings,
    });
    if (generated.reason === 'rest' || !generated.publication || withdrawingOutside(reading))
      return undefined;
    return ladderPrepareParams({
      reading,
      desired: generated.publication,
      reason: generated.reason,
      ...(generated.reason === 'book-crossed'
        ? { bookCrossedSides: generated.bookCrossedSides }
        : {}),
    });
  } catch {
    return undefined;
  }
};

/**
 * Restarts the `book-crossed` cooldown of every side a settled replacement saw crossed and
 * clearable when it was prepared, whatever the replacement's reason.
 * @param crossings - Each side's last clearable crossing timestamp before the act.
 * @param payload - The settled act's payload; one without a reconciliation changes nothing.
 * @returns The crossings with each clearable crossed side stamped at the preparation time.
 */
export const advanceCrossings = (
  crossings: LadderCrossings,
  payload: LadderActPayload,
): LadderCrossings => {
  if (!('reconciliation' in payload)) return crossings;
  const next = { ...crossings };
  for (const side of SIDES) {
    const crossing = payload.reconciliation.bookCrossing[side];
    if (crossing.crossed && crossing.clearable)
      next[side] = payload.reconciliation.preparedAtTimestamp;
  }
  return next;
};
