import type { FactNode, FactReading, KernelDomain } from '@repo/controller';
import type { Emit, GraphBuilder, Keyed, KeyedWrite, Node, Stream } from '@repo/engine';
import type { KernelActivity, KernelRequest, KernelState } from '@repo/kernel';
import type { Hex } from 'viem';

import { act as actPlan, factOf, intentIdOf, parseIntentId } from '@repo/controller';
import { emitTo, every, keyedLevel, keyedMap, keyRecord, watch } from '@repo/engine';

import type {
  FundingAct,
  FundingDecision,
  FundingPolicy,
  FundingReport,
} from '../../application/engine/funding';
import type { FundingValue } from '../../application/engine/world';
import type { FundingTargets } from './quoter-plans';

import { decideFunding, FUNDING_KEY } from '../../application/engine/funding';
import { operatorErrorName } from '../../application/monitoring/operator-error-name.utils';
import { fundingSteps } from './quoter-plans';

/**
 * Every funding act writes this, and nothing else does: one funding act runs at a time, each rests
 * on a read at or after the block that included the last, and none ever holds the book.
 */
const FUNDING_CONFLICT = 'quoter:funding';

/** The block a funding read was pinned to. */
type FundingBasis = Readonly<{ block: number; blockHash: string }>;

/**
 * `decided`: one read's decision; `submitted`: an act went to the kernel; `ended`: an act the kernel
 * took ended, its report naming the transaction that included it, if any.
 */
export type FundingEvent =
  | Readonly<{ type: 'decided'; report: FundingReport }>
  | Readonly<{ type: 'submitted'; intentId: string; act: FundingAct }>
  | Readonly<{ type: 'ended'; intentId: string; notice: string; report: FundingReport }>;

type Sent = Readonly<{ act: FundingAct; report: FundingReport }>;

/** The funding policy's state: the inputs it last saw, and the act the kernel may still hold. */
type Funding = Readonly<{
  gate: boolean;
  lifecycle: KernelState['lifecycle']['kind'] | undefined;
  /**
   * The block of the last funding inclusion, or of the last outcome of a nonce that held a funding
   * transaction, a recovery fill included: a read below it predates that outcome. It never falls in
   * a run, so it outlasts the kernel pruning that nonce; one pruned before its outcome was seen
   * raises it to the head it vanished at.
   */
  mark: number;
  /** The unresolved nonces holding a funding transaction, as a restart or a reorg leaves one. */
  open: readonly number[];
  /** Whether the kernel executes or compensates a funding plan, or holds an open funding nonce. */
  running: boolean;
  decisions: Keyed<FundingDecision> | undefined;
  desires: Keyed<unknown> | undefined;
  /** The digest of the funding read last seen, and of the one the last act ended under. */
  world: string | undefined;
  rested: string | undefined;
  pending: string | undefined;
  sent: Readonly<Record<string, Sent>>;
  /** In a dry run, the last act logged: its receipt moves no balance, so it is never logged again. */
  logged: string | undefined;
  n: number;
}>;

const ANSWERS = new Set(['admitted', 'refused', 'known']);
const ENDED = new Set(['refused', 'abandoned', 'settled', 'compensated', 'failed']);

/**
 * The funding key's read, decision and desire: `writes` takes one read of the signer per block, at
 * most, and `desires` is the fact each funding act rests on.
 * @param g - Graph builder the nodes are declared on.
 * @param domain - The kernel domain the desire registers with, before the kernel takes its facts.
 * @param policy - The mode and, for supplies, the minimum and whether the signer is the maker.
 * @returns The read, its level, the decision, and the desire.
 */
export const declareFundingFacts = (
  g: GraphBuilder,
  domain: KernelDomain<'quoter'>,
  policy: FundingPolicy,
) => {
  const writes = g.node<KeyedWrite<FundingValue, FundingBasis>>('funding.reads');
  const world = keyedLevel(g, 'funding', writes);
  const decisions = keyedMap(g, 'funding.decision', {
    over: world,
    project: ({ value }) => decideFunding(value, policy),
  });
  const desires = domain.fact(
    keyedMap(g, 'funding.desire', { over: decisions, project: ({ value }) => value.desire }),
  );
  return { writes, world, decisions, desires };
};

type FundingOptions = Readonly<{
  runId: string;
  domain: KernelDomain<'quoter'>;
  targets: FundingTargets | undefined;
  world: Node<Keyed<unknown>>;
  decisions: Node<Keyed<FundingDecision>>;
  desires: FactNode<'quoter'>;
  kernel: Node<KernelState>;
  activity: Stream<readonly KernelActivity[]>;
  /** Opens once startup has withdrawn what an earlier run left and readiness passed. */
  gate: Stream<true>;
  requests: Stream<KernelRequest>;
  events: Stream<FundingEvent>;
  dry: boolean;
}>;

/**
 * The signer's funding policy: once the gate opens and the kernel runs, each read whose decision
 * wants a call sends one act resting on the funding desire and writing {@link FUNDING_CONFLICT},
 * while no funding act is pending or running, the read is newer than the one the last act ended
 * under, and it is not below the last funding outcome. An act that fails is reported and decided
 * again from the next read; nothing here halts the kernel or waits on a market.
 * @param g - Graph builder the fold is declared on.
 * @param options - The run id, domain, call targets, upstream nodes, and whether the run is dry.
 * @returns The funding state node.
 */
export const declareFundingActs = (g: GraphBuilder, options: FundingOptions) => {
  const { requests, events } = options;

  const submit = (
    funding: Funding,
    {
      act,
      report,
      evidence,
      block,
      targets,
    }: Readonly<{
      act: FundingAct;
      report: FundingReport;
      evidence: FactReading<'quoter'>;
      block: number;
      targets: FundingTargets;
    }>,
  ): { state: Funding; emit: Emit[] } => {
    const intentId = intentIdOf(FUNDING_KEY, options.runId, { n: funding.n });
    const next = { ...funding, n: funding.n + 1 };
    try {
      const plan = actPlan(options.domain, {
        intentId,
        steps: fundingSteps(targets, act),
        restsOn: [evidence],
        readAt: block,
        conflicts: { writes: [FUNDING_CONFLICT] },
        decision: { key: FUNDING_KEY, kind: act.operation, identity: act.identity },
      });
      return {
        state: {
          ...next,
          pending: intentId,
          sent: { ...funding.sent, [intentId]: { act, report } },
        },
        emit: [
          emitTo(requests, { type: 'Submit', plan }),
          emitTo(events, { type: 'submitted', intentId, act }),
        ],
      };
    } catch (error) {
      const failed: FundingReport = {
        ...report,
        status: 'failed',
        reason: 'refused',
        errorName: operatorErrorName(error),
      };
      return {
        state: { ...next, rested: funding.world },
        emit: [emitTo(events, { type: 'ended', intentId, notice: 'refused', report: failed })],
      };
    }
  };

  const settle = (funding: Funding, now: number): { state: Funding; emit?: Emit[] } => {
    if (!funding.gate || funding.lifecycle !== 'running') return { state: funding };
    if (funding.pending !== undefined || funding.running || Object.keys(funding.sent).length > 0)
      return { state: funding };
    if (funding.rested !== undefined && funding.rested === funding.world) return { state: funding };
    const record = funding.decisions && keyRecord(funding.decisions, FUNDING_KEY);
    if (record?.status !== 'present' || (record.expiry !== undefined && record.expiry <= now))
      return { state: funding };
    const { act, report } = record.value;
    const { block } = record.basis as FundingBasis;
    const { targets } = options;
    if (act === undefined || targets === undefined || block < funding.mark)
      return { state: funding };
    if (options.dry && funding.logged === act.identity) return { state: funding };
    const evidence = factOf(options.desires, funding.desires, FUNDING_KEY);
    if (evidence === undefined) return { state: funding };
    return submit(funding, { act, report, evidence, block, targets });
  };

  const answered = (funding: Funding, activity: readonly KernelActivity[]) => {
    let { pending, rested, logged } = funding;
    const sent = { ...funding.sent };
    const emit: Emit[] = [];
    for (const a of activity) {
      if (a.type !== 'notice') continue;
      const record = sent[a.intentId];
      if (record === undefined) continue;
      if (ANSWERS.has(a.notice) && pending === a.intentId) pending = undefined;
      if (!ENDED.has(a.notice)) continue;
      delete sent[a.intentId];
      rested = funding.world;
      const settled = a.notice === 'settled';
      if (settled && options.dry) logged = record.act.identity;
      const txHash = a.included?.at(-1)?.hash as Hex | undefined;
      const report: FundingReport = {
        ...record.report,
        status: settled ? (options.dry ? 'logged' : 'applied') : 'failed',
        ...(!settled && { reason: a.notice }),
        ...(txHash !== undefined && { txHash }),
      };
      emit.push(emitTo(events, { type: 'ended', intentId: a.intentId, notice: a.notice, report }));
    }
    return { state: { ...funding, pending, rested, logged, sent }, emit };
  };

  const initial: Funding = {
    gate: false,
    lifecycle: undefined,
    mark: -1,
    open: [],
    running: false,
    decisions: undefined,
    desires: undefined,
    world: undefined,
    rested: undefined,
    pending: undefined,
    sent: {},
    logged: undefined,
    n: 0,
  };
  return g.fold('quoter.funding', {
    reads: {
      decisions: watch(options.decisions),
      desires: watch(options.desires),
      world: watch(options.world),
      kernel: watch(options.kernel),
      activity: every(options.activity),
      gate: every(options.gate),
    },
    emits: [requests, events],
    initial,
    applyInput: (funding, input) => {
      if (input.from === 'activity') return answered(funding, input.value);
      if (input.from === 'gate') return { state: { ...funding, gate: true } };
      if (input.from === 'world') return { state: { ...funding, world: input.value.digest } };
      if (input.from === 'desires') return { state: { ...funding, desires: input.value.value } };
      if (input.from === 'kernel') {
        const kernel = input.value.value;
        if (kernel === undefined) return { state: funding };
        const nonces = Object.values(kernel.nonces).filter((record) =>
          record.candidates.some((candidate) => candidate.writes.includes(FUNDING_CONFLICT)),
        );
        const open = nonces.filter((record) => !record.resolution).map((record) => record.nonce);
        const vanished = funding.open.some((nonce) => kernel.nonces[nonce] === undefined);
        return {
          state: {
            ...funding,
            lifecycle: kernel.lifecycle.kind,
            mark: Math.max(
              funding.mark,
              kernel.conflictMarks[FUNDING_CONFLICT] ?? -1,
              ...nonces.map((record) => record.resolution?.block ?? -1),
              vanished ? (kernel.head?.number ?? -1) : -1,
            ),
            open,
            running:
              open.length > 0 ||
              Object.values(kernel.plans).some(
                (plan) =>
                  (plan.status === 'executing' || plan.status === 'compensating') &&
                  parseIntentId(plan.intentId)?.key === FUNDING_KEY,
              ),
          },
        };
      }
      const decisions = input.value.value;
      const record = decisions && keyRecord(decisions, FUNDING_KEY);
      return {
        state: { ...funding, decisions },
        ...(record?.status === 'present' && {
          emit: [emitTo(events, { type: 'decided', report: record.value.report })],
        }),
      };
    },
    afterInputs: (funding, stamp) => settle(funding, stamp.at),
  });
};
