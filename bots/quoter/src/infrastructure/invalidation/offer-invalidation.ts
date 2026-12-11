import type { Entry } from '@repo/kernel';
import type { Address, Hex, PublicClient } from 'viem';

import { midnightAbi } from '@morpho-org/midnight-sdk';
import { midnightCommitmentGroup } from '@repo/validators';

import type { OperatorAdapterOperation } from '../../application/monitoring/operator-error-name.utils';
import type { ConfigService } from '../../config/config.service';
import type { KernelGroup } from '../../kernel';
import type { QuoterEngine, StartupWithdrawal } from '../../run';
import type { MakerOfferGroup } from '../provider/offer-groups.utils';

import { operatorErrorName } from '../../application/monitoring/operator-error-name.utils';
import {
  OfferInvalidationFailedError,
  QuoterStartError,
  BootstrapAdapterError,
  KernelRefusedError,
  KernelStopError,
  OfferInvalidationAdapterError,
} from '../../errors';
import { readLedgerGroups } from '../kernel/quoter-ownership';
import { readMakerOfferGroups } from '../provider/offer-groups.utils';
import { offerInvalidationGroupIds } from './offer-invalidation-group.utils';

/** One cancellation transaction observed immediately after it is broadcast. */
export type OfferInvalidationTransactionSubmittedEvent = {
  event: 'offer-invalidation.transaction-submitted';
  groupId: Hex;
  txHash: Hex;
};

/** One group whose cancellation completed or was rendered in read-only mode. */
type InvalidatedOfferGroup = { groupId: Hex; txHash?: Hex };

/** Successful result for an all-groups or explicitly selected invalidation request. */
export type OfferInvalidationSuccessReport = {
  status: 'applied' | 'logged';
  scope: 'all' | 'group';
  matchedGroups: number;
  invalidatedGroups: readonly InvalidatedOfferGroup[];
};

/** Failed result retaining completed cancellations and sanitized remaining failures. */
export type OfferInvalidationFailureReport = {
  status: 'failed';
  scope: 'all' | 'group';
  matchedGroups: number;
  invalidatedGroups: readonly InvalidatedOfferGroup[];
  failures: readonly {
    stage: 'preflight' | 'selection' | 'invalidation';
    groupId?: Hex;
    errorName: string;
    txHash?: Hex;
  }[];
};

type Failure = OfferInvalidationFailureReport['failures'][number];

/** The chain reads the command's preflight makes. */
type InvalidationClient = Pick<
  PublicClient,
  'getChainId' | 'getCode' | 'getBalance' | 'readContract'
>;

const providerOperation = async <Result>(
  operation: OperatorAdapterOperation,
  execute: () => Promise<Result>,
): Promise<Result> => {
  try {
    return await execute();
  } catch (error) {
    if (error instanceof OfferInvalidationAdapterError) throw error;
    throw new OfferInvalidationAdapterError(operation);
  }
};

/**
 * What one withdrawal did, by lowercase group: the groups it confirmed cancelled, the transaction
 * each one's batch included or last sent, and why the rest are not confirmed, if any are not.
 */
type Withdrawn = Readonly<{
  cancelled: ReadonlySet<string>;
  hashes: ReadonlyMap<string, Hex>;
  error?: unknown;
}>;

/**
 * The `invalidate` command: cancels every active group the API lists for the maker and every group
 * the kernel ledger holds, or one group whether or not the API has indexed it, by starting the
 * quoter over no market, whose startup cancels them through the kernel in batches that each fit the
 * signing policy. A group the ledger does not hold is cancelled as cancel-only. A read-only run
 * renders the same selection and signs nothing. A group is reported cancelled, with its batch's
 * hash, only once that batch settled and the kernel no longer holds any of its groups exposed or
 * live; one the kernel withdrew itself, once its withdrawal executed, with the kernel's hash while
 * the kernel still records it.
 * @param config - Validated runtime config.
 * @param context - `writer`: the signer and an engine start; without a
 * writer the run is read-only. `client`: the process's shared chain read client. `groups` replaces
 * the maker's offer-group read, for tests.
 * @returns `run`, which resolves with an applied or logged report.
 * @throws From `run`: `OfferInvalidationFailedError` when preflight, selection or the cancellation
 * fails, keeping the groups earlier batches cancelled and the transaction a failed batch included;
 * a maker-wide cancellation that stops unclean fails with `KernelStopError`.
 * @remarks The writer runs a kernel over the signer's ledger, so the bot must be stopped first.
 * Preflight checks chain identity, deployed Midnight bytecode and native reserves, without
 * requiring healthy books, archive data, ratifier state, or allowance.
 */
export const createOfferInvalidation = (
  config: ConfigService,
  context: {
    writer?: Readonly<{
      signer: Address;
      start: (options: {
        adopt?: (entry: Entry) => 'withdraw' | 'keep';
        cancel?: readonly Hex[];
        onStartup?: (withdrawal: StartupWithdrawal) => void;
        onStartupSent?: (hash: Hex, groups: readonly Hex[]) => void;
      }) => Promise<QuoterEngine>;
    }>;
    client: InvalidationClient;
    groups?: () => Promise<readonly MakerOfferGroup[]>;
  },
) => {
  const { identity } = config;
  const maker = identity.maker;
  const writer = identity.readOnly ? undefined : context.writer;
  const delegated = !identity.readOnly && identity.method === 'aws';
  const { client } = context;
  const readGroups =
    context.groups ??
    (() =>
      readMakerOfferGroups({
        adapterError: BootstrapAdapterError,
        chainId: config.chainId,
        maker,
        morphoApiBaseUrl: config.morphoApiBaseUrl,
        requestTimeoutMs: config.requestTimeoutMs,
      }));

  const preflight = () =>
    providerOperation('preflight', async () => {
      const [chainId, code, signerBalance, signerAuthorized] = await Promise.all([
        client.getChainId(),
        client.getCode({ address: config.setup.midnight }),
        writer ? client.getBalance({ address: writer.signer }) : undefined,
        writer && delegated
          ? client.readContract({
              address: config.setup.midnight,
              abi: midnightAbi,
              functionName: 'isAuthorized',
              args: [maker, writer.signer],
            })
          : true,
      ]);
      const signerFloor = delegated ? config.setup.signerNativeReserve : config.setup.nativeReserve;
      if (
        chainId !== config.chainId ||
        code === undefined ||
        code === '0x' ||
        (signerBalance !== undefined &&
          (signerFloor === undefined || signerBalance < signerFloor)) ||
        !signerAuthorized
      )
        throw new OfferInvalidationAdapterError('preflight');
    });

  const heldOf = (ledger: readonly KernelGroup[]) =>
    ledger.filter((group) => group.state !== 'retired').map((group) => group.groupId);

  /** The groups the command cancels, or renders read-only: every active indexed group, and every group the ledger holds. */
  const writable = (ledger: readonly KernelGroup[]) =>
    providerOperation('offer-groups-read', async () =>
      offerInvalidationGroupIds(await readGroups(), heldOf(ledger), []),
    );

  /**
   * Starts the quoter over no market, so its startup cancels `groups`: every group the ledger holds
   * and the rest, or only `groupId`, keeping the ledger's other groups for the next start. A group
   * counts as cancelled only once its batch settled and the kernel holds none of that batch's groups
   * exposed or live, or once the kernel's own withdrawal of it executed; each keeps the hash its
   * batch included, or last sent, or the kernel's.
   */
  const withdraw = async (
    start: NonNullable<typeof writer>['start'],
    onSent: (hash: Hex, groups: readonly Hex[]) => void,
    { groups, groupId }: { groups: readonly Hex[]; groupId?: Hex },
  ): Promise<Withdrawn> => {
    let startup: StartupWithdrawal | undefined;
    const hashes = new Map<string, Hex>();
    const settled = (held: readonly string[] = []) => {
      const live = new Set(held.map((id) => id.toLowerCase()));
      return new Set(
        [
          ...(startup?.batches ?? [])
            .filter(
              (batch) =>
                batch.notice === 'settled' &&
                batch.groups.every((id) => !live.has(id.toLowerCase())),
            )
            .flatMap((batch) => batch.groups),
          ...(startup?.kernel ?? []).map((withdrawal) => withdrawal.group),
        ]
          .map((id) => id.toLowerCase())
          .filter((id) => !live.has(id)),
      );
    };
    const withdrawn = (cancelled: ReadonlySet<string>, error?: unknown): Withdrawn => {
      for (const batch of startup?.batches ?? []) {
        const hash = batch.included[0]?.hash as Hex | undefined;
        if (hash) for (const id of batch.groups) hashes.set(id.toLowerCase(), hash);
      }
      for (const { group, hash } of startup?.kernel ?? [])
        if (hash) hashes.set(group.toLowerCase(), hash);
      return { cancelled, hashes, ...(error !== undefined && { error }) };
    };
    let engine: QuoterEngine;
    try {
      engine = await start({
        cancel: groups,
        ...(groupId
          ? {
              adopt: (entry) =>
                midnightCommitmentGroup(entry.spec.id).toLowerCase() === groupId.toLowerCase()
                  ? 'withdraw'
                  : 'keep',
            }
          : {}),
        onStartup: (withdrawal) => {
          startup = withdrawal;
        },
        onStartupSent: (hash, sent) => {
          onSent(
            hash,
            sent.filter((id) => !hashes.has(id.toLowerCase())),
          );
          for (const id of sent) hashes.set(id.toLowerCase(), hash);
        },
      });
    } catch (error) {
      return withdrawn(settled(), error instanceof QuoterStartError ? error.cause : error);
    }
    const held = engine.held().map((id) => id.toLowerCase());
    const remaining = groupId ? held.includes(groupId.toLowerCase()) : held.length > 0;
    const confirmed = startup?.settled === true && !remaining;
    if (groupId || !confirmed) {
      if (groupId) await engine.abandon();
      else {
        engine.stop();
        await engine.stopped;
      }
      return confirmed
        ? withdrawn(settled(held))
        : withdrawn(settled(held), new KernelRefusedError('adopted'));
    }
    engine.stop();
    if ((await engine.stopped).outcome !== 'clean')
      return withdrawn(new Set(), new KernelStopError());
    return withdrawn(settled());
  };

  /** One group's cancellation: what it included, and why it is not confirmed, if it is not. */
  const withdrawGroup = async (
    start: NonNullable<typeof writer>['start'],
    onSent: (hash: Hex, groups: readonly Hex[]) => void,
    groupId: Hex,
  ): Promise<Withdrawn> => {
    try {
      await readLedgerGroups(config.chainId, maker);
      return await withdraw(start, onSent, { groups: [groupId], groupId });
    } catch (error) {
      return { cancelled: new Set(), hashes: new Map(), error };
    }
  };

  return {
    /** Withdraws the selected groups, or renders them in a read-only run. */
    run: async (
      parameters: {
        groupId?: Hex;
        /**
         * Called once per group a startup batch withdraws, when that batch is first broadcast, and
         * never for one the kernel withdraws by itself; a throw never interrupts it.
         */
        onTransactionSubmitted?: (
          event: OfferInvalidationTransactionSubmittedEvent,
        ) => void | Promise<void>;
      } = {},
    ): Promise<OfferInvalidationSuccessReport> => {
      const { groupId } = parameters;
      const scope = groupId ? 'group' : 'all';
      const fail = (
        matchedGroups: number,
        failures: readonly Failure[],
        invalidatedGroups: readonly InvalidatedOfferGroup[] = [],
      ) =>
        new OfferInvalidationFailedError({
          status: 'failed',
          scope,
          matchedGroups,
          invalidatedGroups,
          failures,
        });
      const announce = (txHash: Hex, groupIds: readonly Hex[]) => {
        for (const id of groupIds) {
          try {
            const event = {
              event: 'offer-invalidation.transaction-submitted' as const,
              groupId: id,
              txHash,
            };
            void Promise.resolve(parameters.onTransactionSubmitted?.(event)).catch(() => undefined);
          } catch {
            // Diagnostic output cannot interrupt a withdrawal already broadcast.
          }
        }
      };

      try {
        await preflight();
      } catch (error) {
        throw fail(0, [
          {
            stage: 'preflight',
            ...(groupId ? { groupId } : {}),
            errorName: operatorErrorName(error),
          },
        ]);
      }

      /** The selected groups each with its batch's hash, failing those not confirmed cancelled. */
      const reported = (
        selected: readonly Hex[],
        withdrawn: Withdrawn,
      ): OfferInvalidationSuccessReport => {
        const withHash = (id: Hex) => {
          const txHash = withdrawn.hashes.get(id.toLowerCase());
          return { groupId: id, ...(txHash ? { txHash } : {}) };
        };
        const confirmed = (id: Hex) => withdrawn.cancelled.has(id.toLowerCase());
        const invalidatedGroups = selected.filter(confirmed).map(withHash);
        const unconfirmed = selected.filter((id) => !confirmed(id));
        if (withdrawn.error === undefined && unconfirmed.length === 0)
          return { status: 'applied', scope, matchedGroups: selected.length, invalidatedGroups };
        const errorName = operatorErrorName(withdrawn.error);
        const failures = unconfirmed.map((id) => ({
          stage: 'invalidation' as const,
          ...withHash(id),
          errorName,
        }));
        throw fail(
          selected.length,
          failures.length > 0 ? failures : [{ stage: 'invalidation', errorName }],
          invalidatedGroups,
        );
      };

      if (groupId) {
        if (!writer)
          return { status: 'logged', scope, matchedGroups: 1, invalidatedGroups: [{ groupId }] };
        return reported([groupId], await withdrawGroup(writer.start, announce, groupId));
      }

      let selected: Hex[];
      let ledger: readonly KernelGroup[] = [];
      try {
        ledger = await readLedgerGroups(config.chainId, maker);
        selected = [...new Set(await writable(ledger))];
      } catch (error) {
        throw fail(0, [{ stage: 'selection', errorName: operatorErrorName(error) }]);
      }
      if (!writer)
        return {
          status: 'logged',
          scope,
          matchedGroups: selected.length,
          invalidatedGroups: selected.map((id) => ({ groupId: id })),
        };

      if (selected.length === 0)
        return { status: 'applied', scope, matchedGroups: 0, invalidatedGroups: [] };
      return reported(selected, await withdraw(writer.start, announce, { groups: selected }));
    },
  };
};

/** The `invalidate` command. */
export type OfferInvalidation = ReturnType<typeof createOfferInvalidation>;
