import type { FactNode, FactReading, KernelDomain } from '@repo/controller';
import type { Data, Emit, GraphBuilder, Keyed, KeyRecord, Node, Stream } from '@repo/engine';
import type { KernelActivity, KernelRequest, KernelState, Plan, PlanInput } from '@repo/kernel';
import type { Hex } from 'viem';

import {
  act as actPlan,
  declarePhase,
  factOf,
  intentIdOf,
  parseIntentId,
  withdrawal,
} from '@repo/controller';
import { emitTo, every, keyRecord, latest, watch } from '@repo/engine';
import { midnightCommitmentId } from '@repo/validators';
import { keccak256, stringToHex } from 'viem';

import type { BootstrapActPayload } from '../../application/engine/bootstrap-decision';
import type { Act, Decision, Outcome } from '../../application/engine/decision';
import type { LadderActPayload } from '../../application/engine/ladder-decision';
import type { MarketReport, ReportIdentity } from '../../application/engine/market-report';
import type { SharedPreparation } from '../../application/engine/shared-ladder';
import type { Publication } from '../kernel/quoter-holdings';
import type { AcceptedComponent, ComponentTarget } from '../ladder/ladder-group-ownership.utils';
import type { QuoterSigning } from './quoter-plans';

import {
  BOOK_BUSY,
  marketIdentity,
  unavailableReport,
} from '../../application/engine/market-report';
import { operatorErrorName } from '../../application/monitoring/operator-error-name.utils';
import { liveMarketOf } from '../kernel/quoter-ownership';
import { LADDER_COMPONENT, ladderPublicationOf } from '../ladder/ladder-group-ownership.utils';
import { quoterSteps } from './quoter-plans';

/**
 * Every replacement and redemption writes this, so no two run at once and each market decides from a
 * read after the last one landed.
 */
const BOOK_CONFLICT = 'quoter:book';

/** One market's decision from one world read, and what its preparation would be asked for now. */
export type Decided = Readonly<{
  decision: Decision & Readonly<{ detail: MarketReport }>;
  request?: Readonly<{ digest: string; params: Data }>;
  /** Whether a bootstrap market reaches its initial target at this reading. */
  completes: boolean;
}>;

/** A preparation asked of a market, numbered so a redelivery is refused. */
type PrepareRequest = Readonly<{ key: string; seq: number; digest: string; params: Data }>;

/**
 * `submitted`: an act went to the kernel; `ended`: an act the kernel took ended, with its outcome;
 * `steady`: every market rests and nothing is in flight.
 */
export type ActEvent =
  | Readonly<{ type: 'submitted'; key: string; intentId: string; act: Act }>
  | Readonly<{ type: 'ended'; key: string; outcome: Outcome }>
  | Readonly<{ type: 'steady' }>
  /** A market waiting `heldMs` since the book was first held from it; `by` is the last plan that executed while holding it. */
  | Readonly<{ type: 'held'; key: string; identity: ReportIdentity; by: string; heldMs: number }>;

/**
 * The name of the {@link Turn} the acting fold takes for a market. A waiting turn reads `in_flight`
 * while an act of the market is held, and a decided one `preparing` while its preparation is out,
 * or `unprepared` while it has none built from its current desire. Codes and numbers only.
 */
type QuoterPhase = Readonly<{
  phase:
    | 'gated'
    | 'unread'
    | 'submitted'
    | 'in_flight'
    | 'preparing'
    | 'rested'
    | 'waiting'
    | 'idle';
  detail?:
    | 'predates_own_effect'
    | 'book_held'
    | 'book_busy'
    | 'resting'
    | 'unprepared'
    | 'redeeming';
  /** While `unread`: when its parked workflow's reading went unusable. While the book is held from it: since when. */
  since?: number;
}>;

/** Every {@link QuoterPhase} field, so a field added there and not here fails to compile. */
const PHASE_FIELDS = Object.keys({
  phase: true,
  detail: true,
  since: true,
} satisfies Record<keyof QuoterPhase, true>) as readonly (keyof QuoterPhase)[];

/**
 * An act sent to the kernel as the run's `seq`th submission, with the plan it supersedes and, once
 * the kernel admitted a plan superseding it or a later act of its key settled clearing it, that plan.
 */
type Sent = Readonly<{
  key: string;
  act: Act;
  seq: number;
  supersedes?: string;
  supersededBy?: string;
}>;

/** What the acting policy reads of a plan the kernel executes or compensates. */
type PlanView = Readonly<{
  intentId: string;
  status: 'executing' | 'compensating';
  phase: Plan['phase'];
  recovery: boolean;
  /** The market its intent names; none for the kernel's own recoveries. */
  key?: string;
  lastInclusion?: number;
  /** The version of the first fact its current stage rests on: its market's desire. */
  desire?: string;
  writesBook: boolean;
}>;

/**
 * What the acting policy reads of the kernel's state, so its own state never holds the kernel's
 * headers, witnesses, nonces or durable text.
 */
type KernelView = Readonly<{
  lifecycle: KernelState['lifecycle']['kind'];
  now: number;
  bookMark?: number;
  plans: Readonly<Record<string, PlanView>>;
  /** Every unretired entry by id, with the market whose own live book counts it. */
  held: Readonly<Record<string, Readonly<{ liveFor?: string }>>>;
}>;

const planViewOf = (plan: Plan, status: PlanView['status']): PlanView => {
  const key = parseIntentId(plan.intentId)?.key;
  const desire = plan.evidence?.[0]?.version;
  return {
    intentId: plan.intentId,
    status,
    phase: plan.phase,
    recovery: plan.recovery !== undefined,
    ...(key !== undefined && { key }),
    ...(plan.lastInclusion !== undefined && { lastInclusion: plan.lastInclusion }),
    ...(desire !== undefined && { desire }),
    writesBook: plan.conflicts?.writes?.includes(BOOK_CONFLICT) === true,
  };
};

const kernelViewOf = (state: KernelState | undefined): KernelView | undefined => {
  if (state === undefined) return undefined;
  const plans: Record<string, PlanView> = {};
  for (const plan of Object.values(state.plans))
    if (plan.status === 'executing' || plan.status === 'compensating')
      plans[plan.intentId] = planViewOf(plan, plan.status);
  const held: Record<string, { liveFor?: string }> = {};
  for (const [id, entry] of Object.entries(state.entries)) {
    if (entry.state === 'retired') continue;
    const liveFor = liveMarketOf(entry);
    held[id] = liveFor === undefined ? {} : { liveFor };
  }
  const bookMark = state.conflictMarks[BOOK_CONFLICT];
  return {
    lifecycle: state.lifecycle.kind,
    now: state.now,
    ...(bookMark !== undefined && { bookMark }),
    plans,
    held,
  };
};

/** The acting policy's state: the inputs it last saw, and every act the kernel may still hold. */
type Acting = Readonly<{
  kernel: KernelView | undefined;
  decisions: Keyed<Decided> | undefined;
  desires: Keyed<unknown> | undefined;
  /** The digest of the world read last seen, and of the one last affirmed. */
  world: string | undefined;
  affirmed: string | undefined;
  gate: boolean;
  /**
   * The world read last seen when the gate opened: a market asks for no preparation until a world
   * read lands after it, so none is asked from a read the gate's own read overtakes.
   */
  gatedWorld: string | undefined;
  halted: boolean;
  steady: boolean;
  /** Per market, the digest of the preparation last asked for. */
  asked: Readonly<Record<string, string>>;
  /** Per market, its desire as read when that preparation was asked for, which its act rests on. */
  askedFrom: Readonly<Record<string, FactReading<'quoter'>>>;
  /** Per market, the sequence number of its one preparation not yet answered. */
  preparing: Readonly<Record<string, number>>;
  /** Per market, the act sent and not yet answered. */
  pending: Readonly<Record<string, string>>;
  /**
   * Per market whose last act ended, the `restMark` it ended under: the market acts again
   * only on a newer read, or once that read became unusable, so a decision never repeats an act
   * against the state that act already changed.
   */
  rested: Readonly<Record<string, string>>;
  /** Per parked workflow, when its market's reading went unusable; a usable read clears it. */
  unreadSince: Readonly<Record<string, number>>;
  /**
   * Per market other markets' acts hold the book from: since when, and whether that was reported.
   * It lasts through the market's own book-busy withdrawal, its rests and its preparations, until
   * it sends the act it waited to send, settles on none, or loses a usable read.
   */
  bookWaits: Readonly<Record<string, Readonly<{ since: number; by?: string; reported: boolean }>>>;
  /** Every act the kernel may still hold, by intent id, until it ends. */
  acts: Readonly<Record<string, Sent>>;
  /** What each replacement publishes, kept while its plan runs or the kernel holds its groups. */
  publications: Readonly<Record<string, Publication>>;
  /** Per ladder desk, each component's last settled result; it never advances on anything else. */
  accepted: Readonly<Record<string, Readonly<Record<string, AcceptedComponent>>>>;
  n: number;
}>;

/** What a turn reads beside {@link Acting}: the tables as this settle has written them so far. */
type Written = Pick<Acting, 'pending' | 'acts' | 'asked' | 'askedFrom' | 'preparing'>;

/** A preparation a market's turn asks for, and the desire it is built from. */
type Ask = Readonly<{
  request: NonNullable<Decided['request']>;
  reading: FactReading<'quoter'> | undefined;
}>;

/**
 * The branch one market's turn takes. The acting fold acts on it and `phase` names it, so the
 * phase is the fold's own decision by construction.
 */
type Turn =
  | Readonly<{ branch: 'halt'; reason: string }>
  | Readonly<{ branch: 'submitted' }>
  | Readonly<{ branch: 'rested' }>
  | Readonly<{ branch: 'predates_own_effect' }>
  | Readonly<{
      branch: 'unread';
      /** A parked workflow's wait for a usable read, from `since`. */
      parked?: Readonly<{ intentId: string; since: number }>;
      withdraw?: Readonly<{ ids: readonly string[]; supersedes?: string }>;
    }>
  | Readonly<{
      branch: 'decided';
      ask?: Ask;
      /** The components the decision accepts unchanged, recorded while nothing of the market runs. */
      accept?: Readonly<Record<string, AcceptedComponent>>;
      does:
        | Readonly<{ kind: 'resting' | 'unprepared' }>
        | Readonly<{ kind: 'idle'; steady: boolean }>
        | Readonly<{ kind: 'book_held'; by?: string }>
        | Readonly<{ kind: 'book_busy'; by?: string; ids: readonly string[] }>
        | Readonly<{
            kind: 'send';
            act: Act;
            supersedes?: string;
            evidence?: FactReading<'quoter'>;
          }>;
    }>;

type ActsOptions = Readonly<{
  runId: string;
  keys: readonly string[];
  signing: QuoterSigning;
  decisions: Node<Keyed<Decided>>;
  domain: KernelDomain<'quoter'>;
  /** Each market's desire, the fact its replacement rests on. */
  desires: FactNode<'quoter'>;
  world: Node<Keyed<unknown>>;
  kernel: Node<KernelState>;
  activity: Stream<readonly KernelActivity[]>;
  /** Opens once startup has withdrawn what an earlier run left and readiness passed. */
  gate: Stream<true>;
  /** Each preparation's answer, which ends its market's outstanding preparation. */
  answers: Stream<Readonly<{ key: string; seq: number }>>;
  requests: Stream<KernelRequest>;
  /** Where the acts' events go, which this fold writes. */
  events: Stream<ActEvent>;
  /** How long a withdrawal, which rests on no fact, may take before the kernel gives it up. */
  receiptTimeoutMs: number;
  /** How long a parked workflow waits for a usable read before its book is withdrawn. */
  readValidityMs: number;
  /** How long other markets' acts may hold the book from a market before it is reported, once. */
  heldReportMs: number;
  /** Who each key reports as; an ordinary market's key names it. */
  identityOf?: (key: string) => ReportIdentity;
}>;

/** The phase of a decided turn that is neither in flight nor preparing. */
const DECIDED_PHASES = {
  idle: { phase: 'idle' },
  send: { phase: 'idle' },
  book_held: { phase: 'waiting', detail: 'book_held' },
  book_busy: { phase: 'waiting', detail: 'book_busy' },
  resting: { phase: 'waiting', detail: 'resting' },
  unprepared: { phase: 'waiting', detail: 'unprepared' },
} as const satisfies Record<string, QuoterPhase>;

const ANSWERS = new Set(['admitted', 'refused', 'known']);
const ENDED = new Set(['refused', 'abandoned', 'settled', 'compensated', 'failed']);
/** How a plan ends once the kernel set it aside for its superseding plan; `failed` never is. */
const SET_ASIDE = new Set(['abandoned', 'compensated']);

/**
 * Whether `act`, once settled, clears its market's failure: a quoting act not failed closed, and
 * not a {@link BOOK_BUSY} withdrawal.
 */
const clearsOnSettle = (act: Act) =>
  act.kind !== 'redeem' &&
  act.condition !== BOOK_BUSY &&
  (act.payload as unknown as LadderActPayload | BootstrapActPayload).report.status !== 'failed';

/**
 * Marks, before a batch's ended notices are handled, each act a plan of the batch supersedes: the
 * one an admitted plan names, and every earlier-sent act of the key of a plan whose settlement
 * clears its market's failure.
 */
const markSuperseded = (acts: Record<string, Sent>, activity: readonly KernelActivity[]) => {
  for (const a of activity) {
    if (a.type !== 'notice') continue;
    const record = acts[a.intentId];
    if (record === undefined) continue;
    if (a.notice === 'admitted') {
      const replaced = record.supersedes;
      if (replaced !== undefined && acts[replaced] !== undefined)
        acts[replaced] = { ...acts[replaced], supersededBy: a.intentId };
    } else if (a.notice === 'settled' && clearsOnSettle(record.act)) {
      const earlier = Object.entries(acts).filter(
        ([, sent]) =>
          sent.key === record.key && sent.seq < record.seq && sent.supersededBy === undefined,
      );
      for (const [intentId, sent] of earlier)
        acts[intentId] = { ...sent, supersededBy: a.intentId };
    }
  }
};

/** Whether `act` rests on its market's desire and writes {@link BOOK_CONFLICT}: all but a cancellation. */
const writesBook = (act: Act | undefined) => act !== undefined && act.kind !== 'cancel';

/** What a replacement publishes, recovered from the payload its decision built. */
const publicationOf = (key: string, intentId: string, act: Act): Publication | undefined => {
  if (act.kind !== 'replace') return undefined;
  const payload = act.payload as unknown as
    | Extract<LadderActPayload, { publication: unknown }>
    | Readonly<{
        target: ComponentTarget;
        publication: NonNullable<SharedPreparation['publication']>;
      }>
    | Extract<BootstrapActPayload, { publication: unknown }>;
  if ('offer' in payload) {
    const { groupId, tick, continuousFeeCap } = payload.publication;
    return {
      workflow: 'bootstrap',
      intentId,
      groupId,
      offer: {
        ...payload.offer,
        ...(tick === undefined ? {} : { tick }),
        ...(continuousFeeCap === undefined ? {} : { continuousFeeCap }),
      },
    };
  }
  if ('components' in payload.publication)
    return {
      workflow: 'ladder',
      intentId,
      deskId: key,
      components: payload.publication.components,
    };
  const quote = payload.target[LADDER_COMPONENT]?.[0];
  if (quote === undefined) return undefined;
  const { groups } = payload.publication;
  return { workflow: 'ladder', ...ladderPublicationOf({ intentId, deskId: key, quote, groups }) };
};

/** What a settled act leaves accepted: each component of its target, with what it funded for it. */
const acceptedOf = (
  key: string,
  intentId: string,
  act: Act,
): Readonly<Record<string, AcceptedComponent>> | undefined => {
  const { target } = act.payload as { target?: ComponentTarget };
  if (target === undefined) return undefined;
  const published = publicationOf(key, intentId, act);
  const components = published?.workflow === 'ladder' ? published.components : {};
  return Object.fromEntries(
    Object.entries(target).map(([componentId, desired]) => [
      componentId,
      { desired, funded: components[componentId]?.funded.map((group) => group.groupId) ?? [] },
    ]),
  );
};

const groupsOf = (publication: Publication): readonly Hex[] =>
  publication.workflow === 'ladder'
    ? Object.values(publication.components).flatMap((component) =>
        component.funded.map((group) => group.groupId),
      )
    : [publication.groupId];

/** The plan the kernel executes for a market now, if any: never one of its own recoveries. */
const executingFor = (kernel: KernelView | undefined, key: string): PlanView | undefined =>
  Object.values(kernel?.plans ?? {}).find(
    (plan) => plan.status === 'executing' && !plan.recovery && plan.key === key,
  );

/**
 * A reading taken before one of our own replacements, or this market's own last stage, landed:
 * any act on it would be refused for its stale evidence, so the market waits for a newer read.
 */
const predatesOwnEffect = (
  kernel: KernelView | undefined,
  running: PlanView | undefined,
  block: number,
) => block < (kernel?.bookMark ?? -1) || block < (running?.lastInclusion ?? -1);

/** The executing plan of another market that writes the book, if any. */
const executingHolder = (kernel: KernelView | undefined, key: string) =>
  Object.values(kernel?.plans ?? {}).find(
    (plan) => plan.status === 'executing' && plan.writesBook && plan.key !== key,
  )?.intentId;

/**
 * Another market's act that holds {@link BOOK_CONFLICT}, so the kernel would refuse one now: `by`
 * names it once it executes, and is absent while it is only submitted and may yet be refused.
 */
const bookHolder = (
  { pending, acts }: Readonly<Pick<Acting, 'pending' | 'acts'>>,
  kernel: KernelView | undefined,
  key: string,
): Readonly<{ by?: string }> | undefined => {
  const by = executingHolder(kernel, key);
  if (by !== undefined) return { by };
  return Object.entries(pending).some(
    ([other, intentId]) => other !== key && writesBook(acts[intentId]?.act),
  )
    ? {}
    : undefined;
};

/** The components a decision accepts unchanged, recorded only while nothing of its key runs. */
const acceptedNow = (decision: Decided['decision'], running: PlanView | undefined) =>
  running === undefined
    ? (decision.accept as Readonly<Record<string, AcceptedComponent>> | undefined)
    : undefined;

/** The kernel entries `key`'s live book counts. */
const liveIdsOf = (acting: Acting, key: string) =>
  Object.entries(acting.kernel?.held ?? {}).flatMap(([id, entry]) =>
    entry.liveFor === key ? [id] : [],
  );

/**
 * A held desk's wait: with nothing of its own running, a desk that would replace or redeem
 * withdraws its live offers, so none stays fillable at terms it no longer wants; else it only waits.
 */
const heldTurn = (acting: Acting, key: string, running: PlanView | undefined) => {
  const ids = running === undefined ? liveIdsOf(acting, key) : [];
  return ids.length > 0 ? ({ kind: 'book_busy', ids } as const) : ({ kind: 'book_held' } as const);
};

/**
 * A desk's withdrawal of its live offers while another desk's book write runs. It writes no book,
 * so nothing holds it, and the desk publishes afresh once the book is free.
 */
const bookBusyWithdrawal = (ids: readonly string[]): Act => ({
  kind: 'cancel',
  identity: `withdraw:${ids.join(',')}`,
  payload: {
    cancel: [...ids],
    report: { status: 'applied', action: 'publication-withdrawn', reason: BOOK_BUSY },
  },
  condition: BOOK_BUSY,
});

/** A market's world reading cannot be decided on: the read failed, or it outlived its validity. */
const unusable = (acting: Acting, key: string, now: number) => {
  const decisions = acting.decisions;
  if (decisions === undefined || decisions.coverage.status !== 'complete') return true;
  const fact = keyRecord(decisions, key);
  return fact.status !== 'present' || (fact.expiry !== undefined && fact.expiry <= now);
};

/** What the kernel's admitted acts cancel: affirming those never revives them, so none is affirmed. */
const retiringIds = (acting: Acting) =>
  new Set(
    Object.entries(acting.acts).flatMap(([intentId, { act }]) =>
      acting.kernel?.plans[intentId]?.status === 'executing'
        ? ((act.payload as { cancel?: readonly string[] }).cancel ?? [])
        : [],
    ),
  );

/** The longest text a kernel decision record holds (kernel SPEC §4.1, `validation.ts`). */
const DECISION_TEXT = 256;

/** An act's identity as its plan records it: a longer one, naming many groups, by its hash. */
const recordedIdentity = (identity: string) =>
  identity.length <= DECISION_TEXT ? identity : keccak256(stringToHex(identity));

const FAIL_CLOSED = 'fail-closed';

/** Which world read an act ended under, and whether the act was that read's fail-closed withdrawal. */
const restMark = (world: string | undefined, unread: boolean) =>
  `${unread ? 'unread:' : ''}${world}`;

/** The withdrawal of a market whose reading cannot be decided on, reporting it unavailable. */
const failClosed = (identity: ReportIdentity, ids: readonly string[], reason: string): Act => ({
  kind: 'cancel',
  identity: `withdraw:${ids.join(',')}`,
  payload: { cancel: [...ids], report: unavailableReport(identity, reason) },
  condition: FAIL_CLOSED,
});

/**
 * The quoter's acting policy over its markets' decisions and the kernel's plans. Each world read
 * affirms what every decision keeps; a market's act goes to the kernel when nothing of it executes,
 * or supersedes its parked workflow once the market's desire moved; a market whose reading failed
 * or lapsed withdraws its book. A replacement or a redemption rests on its market's desire and
 * writes `BOOK_CONFLICT`, and a redemption never supersedes a workflow in flight; a
 * cancellation is risk-reducing and rests on nothing. Every act's
 * publication is kept beside it, since the kernel's witness holds offers, never their quote.
 * @param g - Graph builder the acting nodes are declared on.
 * @param options - The run id, market keys, signing, upstream nodes, and the kernel horizon.
 * @returns The acting state node, the prepare-request node it emits to, and `phase`, each market's
 * {@link QuoterPhase} as a map over that state.
 */
export const declareActs = (g: GraphBuilder, options: ActsOptions) => {
  const prepare = g.node<PrepareRequest>('quoter.prepare');
  const { requests, events, identityOf = marketIdentity } = options;

  type Draft = {
    acting: Acting;
    emit: Emit[];
    asked: Record<string, string>;
    askedFrom: Record<string, FactReading<'quoter'>>;
    preparing: Record<string, number>;
    pending: Record<string, string>;
    acts: Record<string, Sent>;
    publications: Record<string, Publication>;
    accepted: Record<string, Readonly<Record<string, AcceptedComponent>>>;
    unreadSince: Record<string, number>;
    bookWaits: Record<string, Acting['bookWaits'][string]>;
    n: number;
    halted: boolean;
  };

  const desireVersion = (acting: Acting, key: string) =>
    factOf(options.desires, acting.desires, key)?.fact.version;

  /** Whether the kernel runs an act of `key` that rests on the market's desire as it is now. */
  const restsOnDesire = (acting: Acting, key: string, running: PlanView | undefined) => {
    const desired = running?.desire;
    return desired !== undefined && desired === desireVersion(acting, key);
  };

  /**
   * The desire a replacement rests on: the reading its preparation was built from, while the market
   * still desires the same thing.
   */
  const preparedFrom = (
    acting: Acting,
    askedFrom: Acting['askedFrom'],
    key: string,
  ): FactReading<'quoter'> | undefined => {
    const built = askedFrom[key];
    return built !== undefined && built.fact.version === desireVersion(acting, key)
      ? built
      : undefined;
  };

  /** Sends `act`, resting on `evidence` when it has some and on nothing, as a withdrawal, otherwise. */
  const submit = (
    draft: Draft,
    key: string,
    {
      act,
      now,
      evidence,
      supersedes,
    }: { act: Act; now: number; evidence?: FactReading<'quoter'>; supersedes?: string },
  ) => {
    const fact = draft.acting.decisions && keyRecord(draft.acting.decisions, key);
    const basis =
      evidence !== undefined && 'block' in evidence.fact.basis
        ? evidence.fact.basis
        : fact?.status === 'present'
          ? (fact.basis as { block?: number })
          : undefined;
    const seq = draft.n++;
    const intentId = intentIdOf(key, options.runId, { n: seq });
    let steps: PlanInput['steps'];
    try {
      steps = quoterSteps(options.signing, act);
    } catch (error) {
      const outcome: Outcome = {
        intentId,
        kind: act.kind,
        notice: 'refused',
        reason: operatorErrorName(error),
        payload: act.payload,
        transactions: [],
      };
      draft.emit.push(emitTo(events, { type: 'ended', key, outcome }));
      return;
    }
    const planned = {
      intentId,
      steps,
      ...(supersedes !== undefined && { supersedes }),
      decision: { key, kind: act.kind, identity: recordedIdentity(act.identity) },
    };
    const block = basis?.block ?? 0;
    const plan = evidence
      ? actPlan(options.domain, {
          ...planned,
          restsOn: [evidence],
          readAt: block,
          conflicts: { writes: [BOOK_CONFLICT] },
        })
      : withdrawal(options.domain, {
          ...planned,
          basisBlock: block,
          expiresAt: now + options.receiptTimeoutMs,
          conflicts: {},
        });
    draft.acts[intentId] = { key, act, seq, ...(supersedes !== undefined && { supersedes }) };
    draft.pending[key] = intentId;
    const publication = publicationOf(key, intentId, act);
    if (publication) draft.publications[intentId] = publication;
    draft.emit.push(
      emitTo(requests, { type: 'Submit', plan }),
      emitTo(events, { type: 'submitted', key, intentId, act }),
    );
  };

  /**
   * A market whose reading cannot be decided on withdraws its book once nothing of it runs. A
   * workflow parked between its stages gets one read's validity to see a usable read, as the one
   * its own inclusion asked for, before the withdrawal supersedes it.
   */
  const unreadTurn = (
    acting: Acting,
    key: string,
    { now, running }: { now: number; running: PlanView | undefined },
  ): Turn => {
    const ids = liveIdsOf(acting, key);
    if (ids.length === 0) return { branch: 'unread' };
    if (running === undefined) return { branch: 'unread', withdraw: { ids } };
    if (running.phase !== 'awaiting-advance') return { branch: 'unread' };
    const parked = {
      intentId: running.intentId,
      since: acting.unreadSince[running.intentId] ?? now,
    };
    if (now - parked.since < options.readValidityMs) return { branch: 'unread', parked };
    return { branch: 'unread', parked, withdraw: { ids, supersedes: running.intentId } };
  };

  /** A usable market's decided turn: ask its preparation, then send, supersede, or wait. */
  const decidedTurn = (
    acting: Acting,
    written: Written,
    {
      key,
      running,
      decided: { decision, request },
    }: { key: string; running: PlanView | undefined; decided: Decided },
  ): Turn => {
    const resting = restsOnDesire(acting, key, running);
    const ask =
      request !== undefined &&
      written.asked[key] !== request.digest &&
      !resting &&
      written.preparing[key] === undefined &&
      acting.world !== acting.gatedWorld
        ? { request, reading: factOf(options.desires, acting.desires, key) }
        : undefined;
    const accept = acceptedNow(decision, running);
    const decided = (does: Extract<Turn, { branch: 'decided' }>['does']): Turn => ({
      branch: 'decided',
      ...(ask && { ask }),
      ...(accept && { accept }),
      does,
    });
    const { act } = decision;
    if (act === undefined) return decided({ kind: 'idle', steady: decision.steady });
    const holder = writesBook(act) ? bookHolder(written, acting.kernel, key) : undefined;
    if (holder !== undefined) return decided({ ...heldTurn(acting, key, running), ...holder });
    if (
      running !== undefined &&
      (act.kind === 'redeem' || !(running.phase === 'awaiting-advance' && !resting))
    )
      return decided({ kind: 'resting' });
    const supersedes = running?.intentId;
    if (act.kind === 'cancel')
      return decided({ kind: 'send', act, ...(supersedes !== undefined && { supersedes }) });
    const evidence =
      act.kind === 'redeem'
        ? factOf(options.desires, acting.desires, key)
        : ask
          ? ask.reading
          : preparedFrom(acting, written.askedFrom, key);
    if (evidence === undefined) return decided({ kind: 'unprepared' });
    return decided({
      kind: 'send',
      act,
      evidence,
      ...(supersedes !== undefined && { supersedes }),
    });
  };

  /** The branch a market's turn takes at `now`, over `acting` and the tables `written` so far. */
  const turnOf = (
    acting: Acting,
    written: Written,
    { key, now }: { key: string; now: number },
  ): Turn => {
    const decided = acting.decisions && keyRecord(acting.decisions, key);
    if (decided?.status === 'present' && decided.value.decision.halt !== undefined)
      return { branch: 'halt', reason: decided.value.decision.halt };
    if (written.pending[key] !== undefined) return { branch: 'submitted' };
    const running = executingFor(acting.kernel, key);
    const unread = unusable(acting, key, now);
    if (acting.rested[key] === restMark(acting.world, unread)) return { branch: 'rested' };
    if (unread) return unreadTurn(acting, key, { now, running });
    const fact = keyRecord(acting.decisions!, key) as Extract<
      KeyRecord<Decided>,
      { status: 'present' }
    >;
    const { block } = fact.basis as { block: number };
    if (predatesOwnEffect(acting.kernel, running, block)) return { branch: 'predates_own_effect' };
    return decidedTurn(acting, written, { key, running, decided: fact.value });
  };

  /** Starts the wait of a market the book is held from, and ends it once the market sends or settles on no act. */
  const timeBookWait = (
    draft: Draft,
    key: string,
    { does, now }: { does: Extract<Turn, { branch: 'decided' }>['does']; now: number },
  ) => {
    if (does.kind === 'send' || (does.kind === 'idle' && does.steady)) delete draft.bookWaits[key];
    if (does.kind === 'book_held' || does.kind === 'book_busy')
      draft.bookWaits[key] = {
        since: now,
        reported: false,
        ...draft.bookWaits[key],
        ...(does.by !== undefined && { by: does.by }),
      };
  };

  /**
   * Reports a wait once, at the market's first turn past `heldReportMs`, whatever that turn is,
   * naming the last plan that executed while holding the book; a wait no executing plan caused is
   * not reported.
   */
  const reportBookWait = (draft: Draft, key: string, now: number) => {
    const wait = draft.bookWaits[key];
    if (wait === undefined || wait.reported || now - wait.since < options.heldReportMs) return;
    const by = wait.by ?? executingHolder(draft.acting.kernel, key);
    if (by === undefined) return;
    draft.emit.push(
      emitTo(events, {
        type: 'held',
        key,
        identity: identityOf(key),
        by,
        heldMs: now - wait.since,
      }),
    );
    draft.bookWaits[key] = { ...wait, reported: true };
  };

  /** One market's turn, acting on the branch {@link turnOf} names. */
  const turn = (draft: Draft, key: string, now: number) => {
    const next = turnOf(draft.acting, draft, { key, now });
    if (next.branch === 'halt') {
      if (!draft.halted) draft.emit.push(emitTo(requests, { type: 'Halt', reason: next.reason }));
      draft.halted = true;
    } else if (next.branch === 'unread') {
      delete draft.bookWaits[key];
      if (next.parked) draft.unreadSince[next.parked.intentId] = next.parked.since;
      if (next.withdraw) {
        const reason = draft.acting.decisions?.coverage.reason ?? 'QuoterReadingUnavailableError';
        const { ids, supersedes } = next.withdraw;
        submit(draft, key, {
          act: failClosed(identityOf(key), ids, reason),
          now,
          evidence: undefined,
          supersedes,
        });
      }
    } else if (next.branch === 'decided') {
      if (next.ask) {
        const seq = draft.n++;
        draft.asked[key] = next.ask.request.digest;
        if (next.ask.reading) draft.askedFrom[key] = next.ask.reading;
        else delete draft.askedFrom[key];
        draft.preparing[key] = seq;
        draft.emit.push(emitTo(prepare, { key, seq, ...next.ask.request }));
      }
      if (next.accept) draft.accepted[key] = { ...draft.accepted[key], ...next.accept };
      const { does } = next;
      timeBookWait(draft, key, { does, now });
      if (does.kind === 'unprepared') {
        delete draft.asked[key];
        delete draft.askedFrom[key];
      } else if (does.kind === 'send') {
        submit(draft, key, {
          act: does.act,
          now,
          evidence: does.evidence,
          supersedes: does.supersedes,
        });
      } else if (does.kind === 'book_busy') {
        submit(draft, key, { act: bookBusyWithdrawal(does.ids), now });
      }
    }
  };

  /** Drops publications whose plan ended and whose groups the kernel no longer holds. */
  const prune = (acting: Acting, publications: Record<string, Publication>) => {
    const entries = acting.kernel?.held ?? {};
    const held = (groupId: Hex) => Object.hasOwn(entries, midnightCommitmentId(groupId));
    for (const [intentId, publication] of Object.entries(publications)) {
      const running = acting.kernel?.plans[intentId] !== undefined;
      if (!running && !(intentId in acting.acts) && !groupsOf(publication).some(held))
        delete publications[intentId];
    }
  };

  const steadyNow = (acting: Acting, draft: Draft) =>
    acting.decisions?.coverage.status === 'complete' &&
    Object.keys(draft.pending).length === 0 &&
    options.keys.every((key) => {
      const fact = keyRecord(acting.decisions!, key);
      return (
        fact.status === 'present' &&
        fact.value.decision.steady &&
        executingFor(acting.kernel, key) === undefined
      );
    });

  const settle = (acting: Acting, now: number): { state: Acting; emit: Emit[] } => {
    const draft: Draft = {
      acting,
      emit: [],
      asked: { ...acting.asked },
      askedFrom: { ...acting.askedFrom },
      preparing: { ...acting.preparing },
      pending: { ...acting.pending },
      acts: { ...acting.acts },
      publications: { ...acting.publications },
      accepted: { ...acting.accepted },
      unreadSince: {},
      bookWaits: { ...acting.bookWaits },
      n: acting.n,
      halted: acting.halted,
    };
    prune(acting, draft.publications);
    const kernel = acting.kernel;
    const open = acting.gate && kernel?.lifecycle === 'running';
    let affirmed = acting.affirmed;
    if (
      open &&
      acting.world !== acting.affirmed &&
      acting.decisions?.coverage.status === 'complete'
    ) {
      affirmed = acting.world;
      const retiring = retiringIds(acting);
      const keep = options.keys
        .flatMap((key) => {
          const fact = keyRecord(acting.decisions!, key);
          return fact.status === 'present' ? fact.value.decision.keep : [];
        })
        .filter((id) => !retiring.has(id));
      if (keep.length > 0) draft.emit.push(emitTo(requests, { type: 'Affirm', ids: keep }));
    }
    if (open)
      for (const key of options.keys) {
        turn(draft, key, now);
        reportBookWait(draft, key, now);
      }
    const steady = open && steadyNow(acting, draft);
    if (steady && !acting.steady) draft.emit.push(emitTo(events, { type: 'steady' }));
    const {
      asked,
      askedFrom,
      preparing,
      pending,
      acts,
      publications,
      accepted,
      unreadSince,
      bookWaits,
      n,
      halted,
    } = draft;
    return {
      state: {
        ...acting,
        affirmed,
        asked,
        askedFrom,
        preparing,
        pending,
        acts,
        publications,
        accepted,
        unreadSince,
        bookWaits,
        n,
        halted,
        steady,
      },
      emit: draft.emit,
    };
  };

  const answered = (acting: Acting, activity: readonly KernelActivity[]) => {
    const pending = { ...acting.pending };
    const acts = { ...acting.acts };
    const rested = { ...acting.rested };
    const accepted = { ...acting.accepted };
    const emit: Emit[] = [];
    markSuperseded(acts, activity);
    for (const a of activity) {
      if (a.type !== 'notice') continue;
      const record = acts[a.intentId];
      if (record === undefined) continue;
      if (ANSWERS.has(a.notice) && pending[record.key] === a.intentId) delete pending[record.key];
      if (!ENDED.has(a.notice)) continue;
      delete acts[a.intentId];
      const result =
        a.notice === 'settled' ? acceptedOf(record.key, a.intentId, record.act) : undefined;
      if (result) accepted[record.key] = { ...accepted[record.key], ...result };
      rested[record.key] = restMark(acting.world, record.act.condition === FAIL_CLOSED);
      const outcome: Outcome = {
        intentId: a.intentId,
        kind: record.act.kind,
        notice: a.notice as Outcome['notice'],
        ...(a.reason !== undefined && { reason: a.reason }),
        ...(record.supersededBy !== undefined &&
          SET_ASIDE.has(a.notice) && { supersededBy: record.supersededBy }),
        payload: record.act.payload,
        transactions: a.included ?? [],
      };
      emit.push(emitTo(events, { type: 'ended', key: record.key, outcome }));
    }
    return { state: { ...acting, pending, acts, rested, accepted }, emit };
  };

  const initial: Acting = {
    kernel: undefined,
    decisions: undefined,
    desires: undefined,
    world: undefined,
    affirmed: undefined,
    gate: false,
    gatedWorld: undefined,
    halted: false,
    steady: false,
    asked: {},
    askedFrom: {},
    preparing: {},
    pending: {},
    rested: {},
    unreadSince: {},
    bookWaits: {},
    acts: {},
    publications: {},
    accepted: {},
    n: 0,
  };
  const state = g.fold('quoter.acts', {
    reads: {
      decisions: watch(options.decisions),
      desires: watch(options.desires),
      world: watch(options.world),
      kernel: watch(options.kernel),
      activity: every(options.activity),
      gate: every(options.gate),
      answer: every(options.answers),
    },
    emits: [requests, prepare, events],
    initial,
    applyInput: (acting, input) => {
      if (input.from === 'activity') return answered(acting, input.value);
      if (input.from === 'gate')
        return {
          state: acting.gate ? acting : { ...acting, gate: true, gatedWorld: acting.world },
        };
      if (input.from === 'answer') {
        const { key, seq } = input.value;
        if (acting.preparing[key] !== seq) return { state: acting };
        const { [key]: _, ...preparing } = acting.preparing;
        return { state: { ...acting, preparing } };
      }
      if (input.from === 'world') return { state: { ...acting, world: input.value.digest } };
      if (input.from === 'kernel')
        return { state: { ...acting, kernel: kernelViewOf(input.value.value) } };
      if (input.from === 'desires') return { state: { ...acting, desires: input.value.value } };
      return { state: { ...acting, decisions: input.value.value } };
    },
    afterInputs: (acting, stamp) => settle(acting, stamp.at),
  });

  /**
   * A market's phase: the {@link Turn} its next turn would take over the state `settle` left, at the
   * kernel's clock, so a rest that ends by expiry alone shows at the next tick the kernel processes.
   */
  const phaseOf = (acting: Acting, key: string): QuoterPhase => {
    const { kernel } = acting;
    if (!acting.gate || kernel?.lifecycle !== 'running') return { phase: 'gated' };
    const next = turnOf(acting, acting, { key, now: kernel.now });
    if (next.branch === 'halt') return { phase: 'gated' };
    if (next.branch === 'submitted') return { phase: 'submitted' };
    if (next.branch === 'unread')
      return { phase: 'unread', ...(next.parked && { since: next.parked.since }) };
    const sent = Object.values(acting.acts).find((record) => record.key === key);
    if (sent)
      return {
        phase: 'in_flight',
        ...(sent.act.kind === 'redeem' && { detail: 'redeeming' }),
        ...(sent.act.condition === BOOK_BUSY && { detail: 'book_busy' }),
      };
    if (next.branch === 'rested') return { phase: 'rested' };
    if (next.branch === 'predates_own_effect')
      return { phase: 'waiting', detail: 'predates_own_effect' };
    if (acting.preparing[key] !== undefined) return { phase: 'preparing' };
    const decided = DECIDED_PHASES[next.ask ? 'unprepared' : next.does.kind];
    const wait = acting.bookWaits[key];
    return wait && (decided === DECIDED_PHASES.book_held || decided === DECIDED_PHASES.book_busy)
      ? { ...decided, since: wait.since }
      : decided;
  };

  const phase = g.scope('quoter.acts', (s) =>
    declarePhase(
      s,
      { acting: latest(state) },
      {
        project: ({ acting }) =>
          Object.fromEntries(options.keys.map((key) => [key, phaseOf(acting, key)])),
        fields: PHASE_FIELDS,
      },
    ),
  );
  return { state, prepare, phase };
};
