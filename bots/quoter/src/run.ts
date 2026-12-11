import type { Data, Node, Runner, RunnerOptions, Source } from '@repo/engine';
import type {
  DurableEntry,
  Entry,
  Inclusion,
  KernelRequest,
  KernelState,
  Notice,
  ReportCommand,
  SendStatus,
} from '@repo/kernel';
import type { Address, Hex } from 'viem';

import { intentIdOf, parseIntentId, runIdAt, withdrawal } from '@repo/controller';
import {
  createGraph,
  createRunner,
  DEFAULT_JOURNAL_IO_TIMEOUT_MS,
  GraphFailedError,
} from '@repo/engine';
import {
  blockTimeMs,
  createHealthMeter,
  createJournalFileSink,
  createLogger,
  type JournalBuildIdentity,
  type JournalRunCap,
  type Logger,
} from '@repo/kit';
import { tryCatch } from '@repo/utils';
import { midnightCancellation, midnightCommitmentGroup } from '@repo/validators';
import { join } from 'node:path';
import { getAddress, isAddressEqual } from 'viem';

import type { PrepareAnswer } from './application/engine/market-decision';
import type { WorldAccounting } from './application/engine/world';
import type { SignerCash } from './application/engine/world';
import type { MonitoringEvent } from './application/monitoring/monitoring-event';
import type { SetupCheckService } from './application/setup/setup-check.service';
import type { ConfigService } from './config/config.service';
import type { QuoterHosting } from './graph';
import type { BootstrapAdapters } from './infrastructure/bootstrap/production-bootstrap';
import type { FundingEvent } from './infrastructure/engine/funding-acts';
import type { ActEvent } from './infrastructure/engine/quoter-acts';
import type { WorldBlock, WorldReads } from './infrastructure/engine/world-reads';
import type { QuoterOwnership } from './infrastructure/kernel/quoter-holdings';
import type { LadderAdapters } from './infrastructure/ladder/production-ladder';
import type { ReadClient, ReadClients } from './infrastructure/provider/read-clients';
import type { ReferenceRates } from './infrastructure/reference/reference-rates';
import type { QuoterReports, WriteFailure } from './report';

import { marketKey } from './application/engine/readings';
import {
  adapterOperationField,
  operatorErrorName,
} from './application/monitoring/operator-error-name.utils';
import { SETUP_CHECK_MONITOR_INTERVAL_MS } from './application/setup/setup-check.service';
import { ratifierType } from './config/supported-chains.utils';
import { ladderDesks } from './domain/ladder-desk';
import {
  ActFailedError,
  ConfigValidationError,
  KernelRefusedError,
  QuoterStartError,
  QuoterTransactionError,
  LadderAdapterError,
  SetupCheckAbortedError,
} from './errors';
import { declareQuoter, type PreparationWorld } from './graph';
import { isBelowMinimumOfferRejection } from './infrastructure/bootstrap/bootstrap-mempool-validation.utils';
import { createProductionBootstrapAdapters } from './infrastructure/bootstrap/production-bootstrap';
import {
  BOOTSTRAP_MONITOR_INTERVAL_MS,
  quoterPollMs,
} from './infrastructure/engine/quoter-cadence';
import { createSignerCashRead, createWorldReads } from './infrastructure/engine/world-reads';
import { createQuoterOwnership } from './infrastructure/kernel/quoter-holdings';
import { createRetiredIndexedLog } from './infrastructure/kernel/retired-indexed';
import { createProductionLadderAdapters } from './infrastructure/ladder/production-ladder';
import { productionReferenceRates } from './infrastructure/reference/reference-rates';
import { strategyStateDirectory } from './infrastructure/strategy-state/strategy-state-file.utils';
import {
  cancellationBatches,
  createKernelLog,
  dryHosting,
  followedChain,
  quoterKernelSpec,
  type QuoterSigner,
  signerFunding,
} from './kernel';
import { createQuoterReporter } from './report';

/** What a run's kernel reported when it stopped, and whether a halt or a failed step stopped it. */
export type QuoterStop = Readonly<{
  outcome: 'clean' | 'unsafe' | 'refused';
  reason: string;
  halt?: string;
  error?: unknown;
}>;

/** One transaction of the startup withdrawal: the groups it cancels, how it ended, what it included. */
export type StartupBatch = Readonly<{
  groups: readonly Hex[];
  notice: Notice;
  included: readonly Inclusion[];
}>;

/**
 * A group an earlier run left that startup's own batches did not withdraw: the kernel withdrew it,
 * by its own withdrawal of one its adoption refused or by a cancellation still in flight when it
 * started. `hash` is the transaction that executed the cancellation, while the kernel still records
 * one.
 */
export type KernelWithdrawal = Readonly<{ group: Hex; hash?: Hex }>;

/**
 * How the startup withdrawal of what an earlier run left ended: whether everything it withdraws
 * stood withdrawn, each of its own batches that ended, in order, and each group the kernel withdrew
 * instead.
 */
export type StartupWithdrawal = Readonly<{
  settled: boolean;
  batches: readonly StartupBatch[];
  kernel: readonly KernelWithdrawal[];
}>;

/** A running quoter's handles: how it stops or settles, and what its kernel holds. */
export type QuoterEngine = Readonly<{
  /** Resolves once the kernel stops, or the graph fails, and says how. */
  stopped: Promise<QuoterStop>;
  /** A one-shot run's end: every market steady with nothing in flight; rejects if an act fails. */
  settled: Promise<void>;
  /** Asks the kernel to withdraw everything and stop. */
  stop: () => void;
  /** Stops at once, leaving what the kernel holds for the next start. */
  abandon: () => Promise<void>;
  /** The groups the kernel holds exposed or live now. */
  held: () => readonly Hex[];
  /** A copy of the kernel's current state, for inspection. */
  kernelState: () => KernelState | undefined;
  /** Whether every market rested with nothing in flight at the last step. */
  steady: () => boolean;
  /** Reads the world and the references again now, after a change the bot did not make. */
  refresh: () => void;
  reports: QuoterReports;
}>;

const STOP_REQUESTED = 'stop requested';
const ENDED = new Set<Notice>(['refused', 'abandoned', 'settled', 'compensated', 'failed']);
const BROADCAST = new Set<SendStatus>(['accepted', 'unknown']);
/** The startup withdrawal of what an earlier run left: it names no market. */
const STARTUP_KEY = 'startup';
/** How often startup looks again at the kernel it waits on. */
const STARTUP_POLL_MS = 100;

/** Waits until `done`, or until the run stops or `signal` aborts, saying which. */
const until = async (
  done: () => boolean,
  stopped: Promise<unknown>,
  { pollMs, signal }: { pollMs: number; signal?: AbortSignal },
): Promise<boolean> => {
  let over = false;
  void stopped.then(
    () => (over = true),
    () => (over = true),
  );
  while (!done()) {
    if (over || signal?.aborted) return false;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return true;
};

const JOURNAL_CAPACITY_BYTES = 16 * 1024 * 1024;

const openJournalFile = (journal: JournalSettings, stateDirectory?: string) =>
  createJournalFileSink({
    directory: join(strategyStateDirectory(stateDirectory), 'journal'),
    graph: 'quoter',
    build: journal.build,
    capacityBytes: JOURNAL_CAPACITY_BYTES,
    runCapBytes: journal.runCapBytes,
  });

/** What a run's kernel reported, as the run reads it. */
const stopOf = (report: ReportCommand): QuoterStop => ({
  outcome: report.outcome,
  reason: report.reason,
  ...(report.reason === STOP_REQUESTED ? {} : { halt: report.reason }),
});

/** The preparation for the strategies that have markets, unless a test replaces it. */
const adaptersFor = (
  config: ConfigService,
  context: Readonly<{ reads: WorldReads; client: ReadClient; inflowReceiver?: Address }>,
  {
    markets,
    overrides,
  }: {
    markets: Readonly<{ ladder: number; bootstrap: number }>;
    overrides?: Readonly<{ ladder?: () => LadderAdapters; bootstrap?: () => BootstrapAdapters }>;
  },
) => ({
  ...(markets.ladder > 0
    ? { ladder: overrides?.ladder?.() ?? createProductionLadderAdapters(config, context) }
    : {}),
  ...(markets.bootstrap > 0
    ? { bootstrap: overrides?.bootstrap?.() ?? createProductionBootstrapAdapters(config, context) }
    : {}),
});

/** What names this run's journal and when it stops to start a fresh one. */
export type JournalSettings = Readonly<{ build: JournalBuildIdentity; runCapBytes: number }>;

/** The parameters a run of the quoter starts from. */
type EngineParameters = Readonly<{
  config: ConfigService;
  /** The process's shared read clients. */
  clients: ReadClients;
  strategies: Readonly<{ ladder: boolean; bootstrap: boolean }>;
  /**
   * Quotes nothing and returns the signer's inflows to the maker: `return-inflows`. It takes no
   * strategy, and a configuration loaded for it, which is in return mode.
   */
  returnInflows?: true;
  signer?: QuoterSigner;
  setup?: Readonly<{
    create: (ownership: QuoterOwnership) => SetupCheckService;
    monitor: boolean;
    /** Replaces the timer between monitoring cycles, for tests. */
    wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  }>;
  adapters?: Readonly<{ ladder?: () => LadderAdapters; bootstrap?: () => BootstrapAdapters }>;
  world?: WorldReads;
  /** Replaces the read of the signer's cash, for tests. */
  signerCash?: (block: WorldBlock) => Promise<SignerCash>;
  references?: ReferenceRates;
  /** Replaces the kernel's hosting, for tests. */
  kernel?: QuoterHosting;
  writeEvent?: (event: MonitoringEvent) => void;
  /** Every act event, after the engine's own handling. */
  onEvent?: (event: ActEvent) => void;
  signal?: AbortSignal;
  until?: 'settled';
  adopt?: (entry: Entry) => 'withdraw' | 'keep';
  /**
   * Groups the startup withdrawal also cancels, whether or not the kernel holds them; one it does
   * not hold is cancelled as cancel-only and retires nothing, and one the kernel withdraws itself is
   * left to the kernel.
   */
  cancel?: readonly Hex[];
  /** Told how the startup withdrawal ended, before startup goes on. */
  onStartup?: (withdrawal: StartupWithdrawal) => void;
  /** Told each funding read's decision and each funding act sent or ended, after the reporter. */
  onFunding?: (event: FundingEvent) => void;
  /**
   * Told each transaction the startup withdrawal broadcasts, with the groups it cancels, whether or
   * not it is ever included.
   */
  onStartupSent?: (hash: Hex, groups: readonly Hex[]) => void;
  dryEntries?: Readonly<Record<string, DurableEntry>>;
  stateDirectory?: string;
  now?: () => number;
  /** The journal file under the state directory, or a sink that replaces it; finalized if the runner cannot be created. */
  journal: JournalSettings | NonNullable<RunnerOptions['journal']>;
  liveLogger?: Logger;
}>;

/** The signer's kernel for a writer, a dry one that signs nothing without a signer, or a test's. */
const hostingFor = (parameters: EngineParameters, writeEvent: (event: MonitoringEvent) => void) => {
  const { config, clients } = parameters;
  const live = parameters.signer
    ? quoterKernelSpec({
        config,
        signer: parameters.signer,
        client: clients.chain,
        writeEvent,
        ...(parameters.stateDirectory ? { stateDirectory: parameters.stateDirectory } : {}),
      })
    : undefined;
  const hosting =
    parameters.kernel ??
    live?.hosting ??
    dryHosting(config, parameters.dryEntries, {
      writeEvent,
      follow: followedChain(config, clients.chain),
    });
  return { hosting, signer: getAddress(hosting.config.account), dry: live === undefined };
};

/**
 * A local signer is the maker, so the top-up would supply the cash its borrowing sells keep for the
 * maker's debt; a read-only run signs nothing. Only a run that quotes refuses, so `invalidate` can
 * still withdraw what such a configuration published.
 */
const refuseLocalTopUpBesideDebt = ({ funding, identity, ladder }: ConfigService) => {
  if (
    funding?.mode !== 'supply' ||
    identity.readOnly ||
    identity.method === 'aws' ||
    ladder.every((item) => item.debt === undefined)
  )
    return;
  throw new ConfigValidationError(
    'CALLBACK_MINIMUM_SUPPLY_ASSETS',
    'conflict',
    "The top-up would supply the cash a local signer's borrowing sells keep for the maker's debt. Sign with an AWS KMS delegate, or remove callback.minimumSupplyAssets or every ladder market's debt",
  );
};

/**
 * How the signer funds the callback in a run that quotes or returns inflows, as the ladder, the
 * plans and the graph take it: who reduce-only sells and redemptions pay instead of the maker, and
 * the funding policy and read. Any other run that quotes nothing, as `invalidate`, neither reads
 * nor funds. With a callback and neither mode on, a signer apart from the maker is still read each
 * poll, and funds nothing. A one-shot run that would pay a signer apart from the maker is refused:
 * nothing funds what its sells or redemptions pay that signer once it exits.
 */
const fundingFor = (
  { config, clients, signerCash, strategies, returnInflows, until }: EngineParameters,
  signer: Address,
) => {
  if (!strategies.ladder && !strategies.bootstrap && !returnInflows)
    return { ladder: {}, signing: {}, graph: {} };
  refuseLocalTopUpBesideDebt(config);
  const readCash = signerCash ?? createSignerCashRead(config, clients.chain, signer);
  const funding = signerFunding(config, signer);
  if (funding === undefined)
    return {
      ladder: {},
      signing: {},
      graph:
        config.callback && !isAddressEqual(signer, config.setup.maker)
          ? { funding: { policy: { mode: 'off' } as const, readCash } }
          : {},
    };
  const { policy, targets, receiver } = funding;
  if (receiver && until === 'settled')
    throw new ConfigValidationError(
      'CALLBACK_MINIMUM_SUPPLY_ASSETS',
      'conflict',
      'A one-shot run stops funding when it exits, so what its sells or redemptions pay the AWS signer, during the run or after it, would stay there. Quote with --monitor or start, or remove callback.minimumSupplyAssets',
    );
  return {
    ladder: receiver ? { inflowReceiver: receiver } : {},
    signing: receiver ? { receiver } : {},
    graph: { funding: { policy, targets, readCash } },
  };
};

/**
 * Refuses a run that only returns inflows beside a strategy, so it never quotes, or over a
 * configuration not in return mode, so it never approves or supplies.
 */
const refuseReturnUnlessReturning = ({ returnInflows, strategies, config }: EngineParameters) => {
  if (!returnInflows) return;
  if (strategies.ladder || strategies.bootstrap || config.funding?.mode !== 'return')
    throw new QuoterTransactionError('configuration');
};

const accountingOf = (config: ConfigService): WorldAccounting => ({
  maker: config.identity.maker,
  marketIds: config.setup.marketIds,
  ...(config.setup.acceptedLossFactor
    ? { acceptedLossFactor: config.setup.acceptedLossFactor }
    : {}),
  v0OfferGroupIds: config.v0OfferGroupIds,
});

/** A strategy's preparation, with a throw kept as a sanitized failed answer. */
const preparationOf =
  (adapters: ReturnType<typeof adaptersFor>) =>
  (
    strategy: 'ladder' | 'bootstrap',
    params: Data,
    world: PreparationWorld,
  ): Promise<PrepareAnswer> =>
    (strategy === 'bootstrap'
      ? adapters.bootstrap!.prepareReplacement({ ...(params as object), ...world } as never)
      : 'deskId' in (params as object)
        ? adapters.ladder!.prepareSharedReplacement({ ...(params as object), ...world } as never)
        : adapters.ladder!.prepareReplacement({ ...(params as object), ...world } as never)
    ).then(
      (value) => ({ ok: true as const, value }) as PrepareAnswer,
      (error: unknown) => ({
        ok: false,
        errorName: operatorErrorName(error),
        ...adapterOperationField(error),
        ...(isBelowMinimumOfferRejection(error) ? { minimumAssets: error.minimumAssets } : {}),
      }),
    );

/** A one-shot run's end: steady, or failed by an act that ended unsettled, or by a stop. */
const settlement = () => {
  let failed: ActFailedError | undefined;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  void promise.catch(() => undefined);
  return {
    settled: promise,
    steady: () => resolve(),
    failed: (error: ActFailedError) => (failed ??= error),
    stopped: (reason: string) => reject(failed ?? new ActFailedError('', 'stopped', reason)),
  };
};

/**
 * One batch of the startup withdrawal, as the kernel takes it; the witness names the batch's
 * `unheld` groups so they retire nothing.
 */
const withdrawalOf = (
  domain: QuoterGraph['domain'],
  config: ConfigService,
  {
    intentId,
    batch,
    unheld,
    head,
    now,
  }: {
    intentId: string;
    batch: readonly Hex[];
    unheld: ReadonlySet<Hex>;
    head: number;
    now: number;
  },
): KernelRequest => {
  const cancelOnly = batch.filter((group) => unheld.has(group));
  return {
    type: 'Submit',
    plan: withdrawal(domain, {
      intentId,
      steps: [
        {
          kind: 'tx',
          payload: midnightCancellation(config.chainId, config.setup.maker, batch),
          ...(cancelOnly.length > 0 && { witness: { cancelOnly } }),
        },
      ],
      expiresAt: now + config.transactionReceiptTimeoutMs,
      basisBlock: head,
      conflicts: {},
    }),
  };
};

type QuoterGraph = ReturnType<typeof declareQuoter>;

/** Whether an entry is one an earlier run left that startup withdraws. */
const adoptedFor = (adopt: EngineParameters['adopt']) => (entry: Entry) =>
  entry.adopted === true &&
  entry.state !== 'retired' &&
  (adopt?.(entry) ?? 'withdraw') === 'withdraw';

/**
 * Whether startup's own batches withdraw an adopted entry. The kernel withdraws one its adoption
 * refused, or one it already neutralizes, and a batch that also retired it would be refused once
 * the kernel's withdrawal retired it first.
 */
const unclaimed = (entry: Entry) =>
  (entry.state === 'exposed' || entry.state === 'live') && !entry.compensate;

/**
 * Whether a withdrawal stands where a settled startup batch leaves its own groups: a transaction
 * that retires the entry executed, so it awaits only finality, or it already retired.
 */
const neutralized = (entry: Entry) =>
  entry.state === 'retired' || (entry.state === 'revoking' && entry.neutralizedAt !== undefined);

/**
 * A group the kernel withdrew, with the transaction that executed its cancellation while the kernel
 * still records it: a nonce's winner cancelled nothing unless it executed and retires the entry.
 */
const kernelWithdrawal = (state: KernelState, entry: Entry): KernelWithdrawal => {
  const group = midnightCommitmentGroup(entry.spec.id);
  const record = entry.neutralizing && state.nonces[entry.neutralizing.nonce];
  const resolution = record?.resolution;
  const winner = record?.candidates.find((candidate) => candidate.hash === resolution?.winner);
  return resolution?.success && resolution.confirmed && winner?.retires.includes(entry.spec.id)
    ? { group, hash: winner.hash as Hex }
    : { group };
};

type StartupRun = {
  parameters: EngineParameters;
  kernel: QuoterGraph['kernel'];
  domain: QuoterGraph['domain'];
  push: <T>(node: Source<T, 'occurrence'>, value: T) => void;
  start: () => Promise<void>;
  state: () => KernelState | undefined;
  stopped: Promise<QuoterStop>;
  fail: (cause: unknown) => Promise<never>;
  startup: Readonly<{
    /** The intent id of batch `batch`, recorded as cancelling `groups`. */
    open: (batch: number, groups: readonly Hex[]) => string;
    ended: (intentId: string) => StartupBatch | undefined;
  }>;
  readiness: () => SetupCheckService | undefined;
  gate: Source<true, 'occurrence'>;
  now: () => number;
};

/**
 * Submits each batch as its own withdrawal once the one before it settled, so every batch is a
 * single transaction whatever it retires. Undefined if no batch ended before startup stopped waiting.
 */
const withdrawInBatches = async (
  run: StartupRun,
  batches: readonly (readonly Hex[])[],
  { unheld, wait }: { unheld: ReadonlySet<Hex>; wait: (done: () => boolean) => Promise<void> },
): Promise<Omit<StartupWithdrawal, 'kernel'> | undefined> => {
  const ended: StartupBatch[] = [];
  for (const [n, batch] of batches.entries()) {
    const id = run.startup.open(n, batch);
    const head = run.state()?.head?.number ?? 0;
    run.push(
      run.kernel.nodes.requests,
      withdrawalOf(run.domain, run.parameters.config, {
        intentId: id,
        batch,
        unheld,
        head,
        now: run.now(),
      }),
    );
    await wait(() => run.startup.ended(id) !== undefined);
    const last = run.startup.ended(id);
    if (last) ended.push(last);
    if (last?.notice !== 'settled')
      return ended.length === 0 ? undefined : { settled: false, batches: ended };
  }
  return { settled: true, batches: ended };
};

/**
 * Starts the kernel, withdraws what an earlier run left, checks readiness, then opens the gate.
 * What the kernel withdraws itself stays out of the startup batches, and the gate waits for it as
 * for them, at most one receipt timeout at a time: once after the batches and again after
 * readiness, which a reorg may outlast. Every refusal, and an abort of `parameters.signal`, stops
 * the kernel first, through `fail`.
 */
const openGate = async (run: StartupRun) => {
  const { parameters, fail } = run;
  const lifecycle = () => run.state()?.lifecycle.kind;
  const wait = async (done: () => boolean) => {
    await until(done, run.stopped, { pollMs: STARTUP_POLL_MS, signal: parameters.signal });
    if (parameters.signal?.aborted) await fail(new SetupCheckAbortedError());
  };
  await run.start();
  await wait(() => lifecycle() !== 'idle' && lifecycle() !== 'starting');
  if (lifecycle() !== 'running') await fail(new KernelRefusedError('start'));

  const adopted = Object.values(run.state()!.entries).filter(adoptedFor(parameters.adopt));
  const ours = adopted.filter(unclaimed);
  const kernels = adopted.filter((entry) => !ours.includes(entry));
  const current = (entry: Entry) => run.state()!.entries[entry.spec.id];
  const open = () =>
    adopted.flatMap((entry) => {
      const held = current(entry);
      return held && !neutralized(held) ? [held] : [];
    });
  const withdrawn = async () => {
    const deadline = run.now() + parameters.config.transactionReceiptTimeoutMs;
    await wait(
      () =>
        lifecycle() !== 'running' ||
        open().length === 0 ||
        open().some(unclaimed) ||
        run.now() >= deadline,
    );
    return lifecycle() === 'running' && open().length === 0;
  };
  const adoptedGroups = new Set(
    adopted.map((entry) => midnightCommitmentGroup(entry.spec.id).toLowerCase()),
  );
  const unheld = [
    ...new Set((parameters.cancel ?? []).map((group) => group.toLowerCase() as Hex)),
  ].filter((group) => !adoptedGroups.has(group));
  if (adopted.length > 0 || unheld.length > 0) {
    const batches = await Promise.resolve()
      .then(() =>
        cancellationBatches(parameters.config, [
          ...ours.map((entry) => midnightCommitmentGroup(entry.spec.id)),
          ...unheld,
        ]),
      )
      .catch(fail);
    const ended = await withdrawInBatches(run, batches, { unheld: new Set(unheld), wait });
    const settled = ended?.settled === true && (await withdrawn());
    if (ended)
      parameters.onStartup?.({
        ...ended,
        settled,
        kernel: kernels.flatMap((entry) => {
          const held = current(entry);
          return held && !neutralized(held) ? [] : [kernelWithdrawal(run.state()!, held ?? entry)];
        }),
      });
    if (!settled) await fail(new KernelRefusedError('adopted'));
  }

  await run.readiness()?.assertReady(parameters.signal).catch(fail);
  if (lifecycle() !== 'running') await fail(new KernelRefusedError('start'));
  if (!(await withdrawn())) await fail(new KernelRefusedError('adopted'));
  run.push(run.gate, true);
};

/**
 * Runs the quoter on the engine: one graph over every configured market of the selected strategies
 * and the kernel for its signer, or a dry kernel that signs nothing without a signer. Startup
 * withdraws every commitment an earlier run left, checks readiness, then opens the gate.
 * @param parameters - The configuration and strategies, or `returnInflows`, the loaded signer (a
 * run without one is dry and sends nothing), readiness checked once before the gate opens and
 * optionally monitored, the monitoring writer, and which commitments an earlier run left startup
 * withdraws: all of them unless `adopt` says `keep`.
 * @returns The running quoter.
 * @throws `QuoterTransactionError` (`configuration`) when `returnInflows` comes with a strategy or
 * a configuration not in return mode;
 * `ConfigValidationError` (`conflict`) when a run that quotes would top up from a local signer
 * beside `debt`, or a one-shot run would pay a signer apart from the maker;
 * `QuoterStartError` when the kernel refuses to start, what an earlier run left cannot be
 * withdrawn, the startup readiness check fails, or `signal` aborts during startup; the kernel is
 * stopped first.
 */
export const startQuoterEngine = async (parameters: EngineParameters): Promise<QuoterEngine> => {
  refuseReturnUnlessReturning(parameters);
  const { config, clients } = parameters;
  const now = parameters.now ?? Date.now;
  const ladder = parameters.strategies.ladder ? config.ladder : [];
  const bootstrap = parameters.strategies.bootstrap ? config.bootstrap : [];
  const writeEvent = (event: MonitoringEvent) => parameters.writeEvent?.(event);
  const world = parameters.world ?? createWorldReads(config, clients.chain);
  const observeRetiredIndexed = createRetiredIndexedLog({
    blockTimeMs: blockTimeMs(config.chainId),
    now,
    write: writeEvent,
  });
  const reads: WorldReads = {
    ...world,
    readGroups: async () => {
      const groups = await world.readGroups();
      observeRetiredIndexed(
        kernelState(),
        groups.map((group) => group.id),
      );
      return groups;
    },
  };
  const { hosting, signer, dry } = hostingFor(parameters, writeEvent);
  const funding = fundingFor(parameters, signer);
  const keys = [
    ...bootstrap.map((item) => marketKey('bootstrap', item.marketId)),
    ...ladderDesks(ladder).map((desk) => desk.key),
  ];
  const reporter = createQuoterReporter({
    keys,
    emit: writeEvent,
    onWriteError: (error: unknown, failed: WriteFailure) =>
      console.error(
        JSON.stringify({
          event: 'monitoring.write-failed',
          errorName: operatorErrorName(error),
          failed,
        }),
      ),
  });

  let runner: Runner | undefined;
  const read = <T>(node: Node<T>) => runner?.read(node);
  const kernelState = () => read(graph.kernel.nodes.state);
  const ownership = createQuoterOwnership(
    kernelState,
    () => Object.values(read(graph.acts.state)?.publications ?? {}),
    { v0GroupIds: config.v0OfferGroupIds },
  );
  const adapters = adaptersFor(
    config,
    { reads, client: clients.chain, ...funding.ladder },
    {
      markets: { ladder: ladder.length, bootstrap: bootstrap.length },
      overrides: parameters.adapters,
    },
  );
  const runId = runIdAt(now());
  const startupIdOf = (batch: number) => intentIdOf(STARTUP_KEY, runId, { n: batch });
  const isStartup = (intentId: string) => {
    const parsed = parseIntentId(intentId);
    return parsed?.key === STARTUP_KEY && parsed.runId === runId;
  };
  const startupGroups = new Map<string, readonly Hex[]>();
  const startup = new Map<string, StartupBatch>();
  const settling = settlement();
  const logKernel = createKernelLog(writeEvent);

  const g = createGraph('quoter');
  const graph = declareQuoter(g, {
    runId,
    ladder,
    bootstrap,
    accounting: accountingOf(config),
    redeemWithdrawable: config.redeemWithdrawable,
    signing: {
      chainId: config.chainId,
      maker: config.setup.maker,
      signer,
      ...funding.signing,
      ratifier: () => {
        const type = ratifierType(config.setup.ratifier, config.chainId);
        if (!type) throw new LadderAdapterError('unsupported-ratifier');
        return type;
      },
    },
    kernel: hosting,
    dry,
    reads,
    ...funding.graph,
    rates: parameters.references ?? productionReferenceRates(config, clients.reference),
    prepare: preparationOf(adapters),
    validate: (workflow, tree, payload) =>
      workflow === 'ladder'
        ? adapters.ladder!.validateRatified(tree)
        : adapters.bootstrap!.validateRatified(payload),
    timing: {
      everyMs: quoterPollMs(ladder),
      bootstrapEveryMs: BOOTSTRAP_MONITOR_INTERVAL_MS,
      receiptTimeoutMs: config.transactionReceiptTimeoutMs,
    },
    now,
    ...(parameters.setup?.monitor && {
      readiness: {
        create: parameters.setup.create,
        intervalMs: SETUP_CHECK_MONITOR_INTERVAL_MS,
        ...(parameters.setup.wait && { wait: parameters.setup.wait }),
      },
    }),
    onActivity: (activity) => {
      for (const a of activity) {
        if (a.type === 'sent' && isStartup(a.intentId) && BROADCAST.has(a.status))
          parameters.onStartupSent?.(a.hash as Hex, startupGroups.get(a.intentId) ?? []);
        if (a.type === 'alarm')
          writeEvent({
            event: 'kernel.alarm',
            reason: a.reason,
            ...(a.intentId !== undefined && { intentId: a.intentId }),
          });
        if (a.type !== 'notice') continue;
        if (isStartup(a.intentId) && ENDED.has(a.notice))
          startup.set(a.intentId, {
            groups: startupGroups.get(a.intentId) ?? [],
            notice: a.notice,
            included: a.included ?? [],
          });
        writeEvent({
          event: 'kernel.notice',
          intentId: a.intentId,
          notice: a.notice,
          ...(a.reason ? { reason: a.reason } : {}),
        });
      }
      if (!dry) logKernel(activity);
    },
    onReport: reporter.onReport,
    onFunding: (event) => {
      reporter.onFunding(event);
      parameters.onFunding?.(event);
    },
    onAdvance: ({ intentId, stage, block }) =>
      writeEvent({ event: 'kernel.advance', intentId, stage, block }),
    onSetup: reporter.onSetup,
    ...(parameters.liveLogger && { liveLogger: parameters.liveLogger }),
    onEvent: (event) => {
      if (event.type === 'held') {
        const { workflow, marketId, deskId } = event.identity;
        writeEvent({
          event: 'book.held',
          workflow,
          marketId,
          ...(deskId !== undefined && { deskId }),
          intentId: event.by,
          heldMs: event.heldMs,
        });
      }
      if (parameters.until === 'settled') {
        if (event.type === 'steady') settling.steady();
        if (event.type === 'ended' && event.outcome.notice !== 'settled') {
          const { notice, reason } = event.outcome;
          settling.failed(new ActFailedError(event.key, notice, reason));
          active.push(graph.kernel.nodes.requests, { type: 'Halt', reason: `act ${notice}` });
        }
      }
      parameters.onEvent?.(event);
    },
  });
  let journal: NonNullable<RunnerOptions['journal']>;
  let runCapReached: Promise<JournalRunCap> | undefined;
  if ('sink' in parameters.journal) journal = parameters.journal;
  else {
    const file = await openJournalFile(parameters.journal, parameters.stateDirectory);
    if (file.pruned.files > 0) writeEvent({ event: 'journal.pruned', ...file.pruned });
    journal = file.journal;
    runCapReached = file.runCapReached;
  }
  try {
    const built = g.build();
    graph.live.describe(built);
    runner = createRunner(built, {
      now,
      journal,
      observe: graph.live.observe,
      meter: createHealthMeter({
        logger:
          parameters.liveLogger ??
          createLogger('info', {
            env: {},
            context: { bot: 'quoter-bot', chainId: config.chainId },
          }),
        kernel: graph.kernel.nodes,
      }),
    });
  } catch (error) {
    const finalized = await tryCatch(
      journal.sink.finalize(
        AbortSignal.timeout(journal.ioTimeoutMs ?? DEFAULT_JOURNAL_IO_TIMEOUT_MS),
        { clean: false },
      ),
    );
    throw finalized.error
      ? new AggregateError(
          [error, finalized.error],
          'the runner was not created and its journal did not finalize',
        )
      : error;
  }
  const active = runner;
  const reported = (report: ReportCommand): QuoterStop => {
    try {
      writeEvent({
        event: 'kernel.stopped',
        outcome: report.outcome,
        reason: report.reason,
        openEntries: report.open.entries.length,
        openNonces: report.open.nonces.length,
      });
    } catch {
      // A failing writer must not turn how the kernel stopped into a rejection.
    }
    return stopOf(report);
  };
  const stopped: Promise<QuoterStop> = active.stopped.then(
    (value) => reported(value as ReportCommand),
    (error: unknown): QuoterStop =>
      error instanceof GraphFailedError && error.stop !== undefined
        ? { ...reported(error.stop as ReportCommand), error: error.cause }
        : { outcome: 'unsafe', reason: 'graph failed', error },
  );
  void stopped.then((report) => {
    graph.live.flush();
    settling.stopped(report.reason);
  });
  const stop = () => active.push(graph.kernel.nodes.requests, { type: 'Stop' });
  const fail = async (cause: unknown): Promise<never> => {
    stop();
    throw new QuoterStartError(cause, await stopped);
  };

  await openGate({
    parameters,
    kernel: graph.kernel,
    domain: graph.domain,
    push: (node, value) => active.push(node, value),
    start: () => graph.kernel.start(active),
    state: kernelState,
    stopped,
    fail,
    startup: {
      open: (batch, groups) => {
        const id = startupIdOf(batch);
        startupGroups.set(id, groups);
        return id;
      },
      ended: (intentId) => startup.get(intentId),
    },
    readiness: () => parameters.setup?.create(ownership),
    gate: graph.gate,
    now,
  });
  let ended = false;
  void stopped.then(() => (ended = true));
  void runCapReached?.then((cap) => {
    if (ended) return;
    writeEvent({ event: 'journal.capped', ...cap });
    stop();
  });

  return {
    stopped,
    settled: settling.settled,
    stop,
    abandon: () => active.abandon().finally(() => graph.live.flush()),
    kernelState: () => structuredClone(kernelState()),
    steady: () => read(graph.acts.state)?.steady === true,
    refresh: () => active.push(graph.gate, true),
    held: () =>
      Object.values(kernelState()?.entries ?? {}).flatMap((entry) =>
        entry.state === 'exposed' || entry.state === 'live'
          ? [midnightCommitmentGroup(entry.spec.id)]
          : [],
      ),
    reports: reporter.reports,
  };
};
