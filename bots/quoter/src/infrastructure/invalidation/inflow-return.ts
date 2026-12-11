import type { DurableEntry, KernelState } from '@repo/kernel';
import type { Address, BlockTag, Hex, PublicClient, TransactionReceipt } from 'viem';

import { midnightAbi } from '@morpho-org/midnight-sdk';
import { getChainAddress } from '@morpho-org/morpho-ts';
import { MidnightAbi } from '@repo/contracts';
import { blockTagAt } from '@repo/kit';
import { tryCatch } from '@repo/utils';
import { midnightCommitmentGroup } from '@repo/validators';
import { setTimeout as sleep } from 'node:timers/promises';
import { erc20Abi, isAddressEqual, parseEventLogs, TransactionReceiptNotFoundError } from 'viem';

import type { FundingReport } from '../../application/engine/funding';
import type { ConfigService } from '../../config/config.service';
import type { QuoterEngine } from '../../run';
import type { FundingEvent } from '../engine/funding-acts';

import { operatorErrorName } from '../../application/monitoring/operator-error-name.utils';
import {
  ConfigValidationError,
  InflowReturnFailedError,
  KernelStopError,
  QuoterStartError,
  QuoterTransactionError,
  SetupCheckAbortedError,
} from '../../errors';
import { marketFromContract } from '../setup-state/viem-setup-state.utils';

/** How often the run looks again at the kernel and the finalized block. */
const POLL_MS = 250;
/** Funding reads, or funding acts, failing this many times in a row end the run. */
const FUNDING_FAILURE_LIMIT = 5;

/** A transfer to the maker the kernel saw included. */
type Transfer = Readonly<{ assets: bigint; txHash?: Hex }>;

/** The signer's loan-asset balance at a finalized block, with that block's timestamp. */
type SignerBalance = Readonly<{ assets: bigint; block: number; timestamp: bigint }>;

/**
 * A run that stopped clean: the transfers it saw included, and a read of the signer at a finalized
 * block, taken once no signer transaction was short of finality, below the return minimum.
 */
export type InflowReturnReport = Readonly<{
  status: 'applied';
  signer: Address;
  transfers: readonly Transfer[];
  signerBalance: SignerBalance;
}>;

/**
 * A run that refused or stopped short. `revocation-unproven`: `--revocation` names no transaction,
 * final and canonical at the finalized `block`, recording the maker's revocation of the signer, or
 * the maker still authorizes the signer at that block or at the head, or a read failed.
 * `loan-asset-mismatch`: `LOAN_ASSET_ADDRESS` is not the loan token of every configured Market and
 * of the callback's Blue Market, no Market names one, or a read failed. `ledger-open`: the signer's ledger holds
 * `openGroups` an earlier run left that have not expired. `funding-failed`: funding reads or acts
 * failed `FUNDING_FAILURE_LIMIT` times in a row. `return-incomplete`: the failure `errorName`
 * names or, without one, a transfer sent after the final read, which that read no longer proves.
 * `signal`: the shutdown signal.
 */
export type InflowReturnFailureReport = Readonly<{
  status: 'failed';
  reason:
    | 'revocation-unproven'
    | 'loan-asset-mismatch'
    | 'ledger-open'
    | 'signal'
    | 'return-incomplete'
    | 'funding-failed';
  signer: Address;
  errorName?: string;
  block?: number;
  openGroups?: readonly Hex[];
  fundingFailure?: Pick<FundingReport, 'status' | 'errorName' | 'reason'>;
  transfers: readonly Transfer[];
  signerBalance?: SignerBalance;
}>;

type Failure = Omit<InflowReturnFailureReport, 'status' | 'signer' | 'transfers' | 'signerBalance'>;

/** No signer transaction the kernel holds is short of finality. */
const transactionsFinal = (state: KernelState) =>
  Object.keys(state.nonces).length === 0 &&
  Object.values(state.plans).every(
    (plan) => plan.status !== 'executing' && plan.status !== 'compensating',
  );

/** The highest final block at or above `from` whose hash the kernel's chain source vouched for. */
const vouchedFinal = (state: KernelState, from: number) => {
  const block = Object.keys(state.headers)
    .map(Number)
    .filter((n) => n >= from && n <= state.finalized.number)
    .reduce((highest, n) => Math.max(highest, n), -1);
  return block < 0 ? undefined : { block, hash: state.headers[block] as Hex };
};

const incomplete = (error: unknown): Failure => ({
  reason: 'return-incomplete',
  errorName: operatorErrorName(error instanceof QuoterStartError ? error.cause : error),
});

/**
 * The `return-inflows` command, the last step of retiring an AWS signer: once the maker's revocation
 * of the signer is final, no offer the signer ratified can fill and Midnight pays it nothing, so the
 * run transfers the signer's loan-asset balance to the maker, quoting nothing. It starts the quoter
 * over no market with `returnInflows`, whose funding only transfers that balance, and stops clean
 * once a read at a finalized block, taken after every signer transaction is final and pinned by the
 * hash the kernel holds for it, shows the balance below the return minimum.
 * @param config - Validated runtime config.
 * @param context - `writer`: the signer, its kernel ledger's entries, and an engine start told each
 * funding event. `client`: the process's shared chain read client.
 * @returns `run`, which resolves with the applied report.
 * @throws `ConfigValidationError` for a local signer, which is the maker, a read-only run, which
 * has no signer, or a `FINALITY` other than `finalized`; `QuoterTransactionError`
 * (`configuration`) for a configuration not loaded in return mode; from `run`,
 * `InflowReturnFailedError` before the kernel starts when `revocation` is no final, canonical
 * transaction recording the maker's revocation of the signer, the maker authorizes the signer at a
 * finalized block or at the head, or the ledger holds an unexpired entry, which a revoked signer
 * can't cancel, and after it when startup fails, the kernel stops or leaves `running`, a read fails, `signal`
 * aborts, funding fails `FUNDING_FAILURE_LIMIT` times in a row, the final stop is not the run's
 * own clean one, or a transfer was sent after the final read.
 */
export const createInflowReturn = (
  config: ConfigService,
  context: {
    writer?: Readonly<{
      signer: Address;
      ledger: () => Promise<Readonly<Record<string, DurableEntry>>>;
      start: (options: {
        onFunding: (event: FundingEvent) => void;
        signal?: AbortSignal;
      }) => Promise<QuoterEngine>;
    }>;
    client: Pick<PublicClient, 'readContract' | 'getBlock' | 'getTransactionReceipt'>;
  },
) => {
  const { identity, funding } = config;
  const { writer, client } = context;
  if (identity.readOnly || identity.method !== 'aws' || writer === undefined)
    throw new ConfigValidationError(
      'KEY_STORAGE_METHOD',
      'unsupported',
      'return-inflows needs an AWS KMS delegate: a local signer is the maker, whose inflows already reach it, and a read-only run has no signer',
    );
  if (config.finality !== 'finalized')
    throw new ConfigValidationError(
      'FINALITY',
      'unsupported',
      'return-inflows needs FINALITY=finalized: a key can be retired only on a finalized proof',
    );
  if (funding?.mode !== 'return') throw new QuoterTransactionError('configuration');
  const { minimumReturnAssets } = funding;
  const { signer } = writer;
  return {
    /** Proves `revocation`, then returns the signer's balance until a final read shows it below the minimum. */
    run: async ({
      revocation,
      signal,
    }: {
      revocation: Hex;
      signal?: AbortSignal;
    }): Promise<InflowReturnReport> => {
      const transfers: Transfer[] = [];
      let signerBalance: SignerBalance | undefined;
      let submitted = 0;
      const fundingFailures = { read: 0, act: 0 };
      let fundingStall: InflowReturnFailureReport['fundingFailure'];
      const fail = (failure: Failure) =>
        new InflowReturnFailedError({
          status: 'failed',
          ...(signal?.aborted ? { reason: 'signal' as const } : failure),
          signer,
          transfers: [...transfers],
          ...(signerBalance && { signerBalance }),
        });
      /** Counts transfers sent and records those included, and latches the failure that first ends a streak of `FUNDING_FAILURE_LIMIT`. */
      const onFunding = (event: FundingEvent) => {
        if (event.type === 'submitted') {
          submitted += 1;
          return;
        }
        const { report } = event;
        if (event.type === 'ended' && report.status === 'applied' && report.amountAssets)
          transfers.push({
            assets: report.amountAssets,
            ...(report.txHash && { txHash: report.txHash }),
          });
        if (fundingStall) return;
        const kind = event.type === 'decided' ? 'read' : 'act';
        const failed = report.status === 'unavailable' || report.status === 'failed';
        fundingFailures[kind] = failed ? fundingFailures[kind] + 1 : 0;
        if (fundingFailures[kind] < FUNDING_FAILURE_LIMIT) return;
        const { status, errorName, reason } = report;
        fundingStall = { status, ...(errorName && { errorName }), ...(reason && { reason }) };
      };
      /**
       * Refuses unless `revocation` is a canonical transaction at or before a finalized block in
       * which Midnight records the configured maker revoking the signer, which only the maker or its
       * delegate can do, so the balance goes to the maker that retired the key; unless the maker
       * authorizes the signer neither at that finalized block nor at the head, since it may have
       * authorized it again; unless `LOAN_ASSET_ADDRESS` is the loan token of every configured
       * Market and of the callback's Blue Market, so the sweep moves the token the signer was paid;
       * and unless the ledger holds no entry whose offers have not expired at that block: the kernel
       * would have to cancel it, and a revoked signer's cancellation reverts.
       */
      const preflight = async (revocation: Hex) => {
        const midnight = getChainAddress(config.chainId, 'midnight');
        const authorizedAt = (blockTag: BlockTag) =>
          client.readContract({
            address: midnight,
            abi: midnightAbi,
            functionName: 'isAuthorized',
            args: [identity.maker, signer],
            blockTag,
          });
        const revokes = (receipt: TransactionReceipt) =>
          parseEventLogs({
            abi: MidnightAbi,
            eventName: 'SetIsAuthorized',
            logs: receipt.logs,
          }).some(
            ({ address, args }) =>
              isAddressEqual(address, midnight) &&
              isAddressEqual(args.authorized, signer) &&
              isAddressEqual(args.onBehalf, identity.maker) &&
              !args.newIsAuthorized,
          );
        const read = await tryCatch(
          (async () => {
            const finalized = await client.getBlock({ blockTag: 'finalized' });
            const [atFinalized, atHead, receipt] = await Promise.all([
              authorizedAt(blockTagAt(finalized.hash)),
              authorizedAt('latest'),
              client.getTransactionReceipt({ hash: revocation }).catch((error: unknown) => {
                if (error instanceof TransactionReceiptNotFoundError) return undefined;
                throw error;
              }),
            ]);
            const final = receipt !== undefined && receipt.blockNumber <= finalized.number;
            const revoked =
              final &&
              (await client.getBlock({ blockNumber: receipt.blockNumber })).hash ===
                receipt.blockHash &&
              revokes(receipt);
            return { finalized, proven: revoked && !atFinalized && !atHead };
          })(),
        );
        if (read.error)
          throw fail({ reason: 'revocation-unproven', errorName: operatorErrorName(read.error) });
        const { finalized, proven } = read.data;
        if (!proven) throw fail({ reason: 'revocation-unproven', block: Number(finalized.number) });
        const loanTokens = await tryCatch(
          Promise.all(
            config.setup.marketIds.map(
              async (id) =>
                marketFromContract(
                  await client.readContract({
                    address: midnight,
                    abi: midnightAbi,
                    functionName: 'toMarket',
                    args: [id],
                  }),
                ).loanToken,
            ),
          ),
        );
        if (loanTokens.error)
          throw fail({
            reason: 'loan-asset-mismatch',
            errorName: operatorErrorName(loanTokens.error),
          });
        const tokens = [
          ...loanTokens.data,
          ...(config.callback ? [config.callback.marketParams.loanToken] : []),
        ];
        if (
          tokens.length === 0 ||
          tokens.some((token) => !isAddressEqual(token, config.setup.loanAsset))
        )
          throw fail({ reason: 'loan-asset-mismatch' });
        const openGroups = Object.values(await writer.ledger()).flatMap((entry) =>
          entry.spec.expiry >= finalized.timestamp ? [midnightCommitmentGroup(entry.spec.id)] : [],
        );
        if (openGroups.length > 0) throw fail({ reason: 'ledger-open', openGroups });
      };
      /** The kernel's state while the run may go on. */
      const runningState = (engine: QuoterEngine, stopped: boolean) => {
        if (signal?.aborted) throw new SetupCheckAbortedError();
        const state = engine.kernelState();
        if (stopped || state?.lifecycle.kind !== 'running') throw new KernelStopError();
        if (fundingStall) throw fail({ reason: 'funding-failed', fundingFailure: fundingStall });
        return state;
      };
      /**
       * Polls the kernel until a read at a final block no older than the head every signer
       * transaction was first final at, pinned by its hash, shows the signer below the return
       * minimum. A balance at the minimum or above, a transaction since, or a nonce taken while the
       * read was out, starts the wait again. Returns the read with the transfers sent before it.
       */
      const watch = async (engine: QuoterEngine) => {
        let stopped = false;
        void engine.stopped.then(() => (stopped = true));
        let since: number | undefined;
        let read = -1;
        for (;;) {
          const state = runningState(engine, stopped);
          since = transactionsFinal(state) ? (since ?? state.head?.number) : undefined;
          const proof =
            since === undefined ? undefined : vouchedFinal(state, Math.max(since, read + 1));
          if (proof === undefined) {
            await sleep(POLL_MS);
            continue;
          }
          read = proof.block;
          const sent = submitted;
          const [assets, { timestamp }] = await Promise.all([
            client.readContract({
              address: config.setup.loanAsset,
              abi: erc20Abi,
              functionName: 'balanceOf',
              args: [signer],
              blockTag: blockTagAt(proof.hash),
            }),
            client.getBlock({ blockHash: proof.hash }),
          ]);
          const after = runningState(engine, stopped);
          if (after.nextNonce !== state.nextNonce || !transactionsFinal(after)) {
            since = undefined;
            continue;
          }
          const balance = { assets, block: proof.block, timestamp };
          signerBalance = balance;
          if (assets < minimumReturnAssets) return { balance, sent };
        }
      };
      let engine: QuoterEngine;
      try {
        await preflight(revocation);
        engine = await writer.start({ onFunding, ...(signal && { signal }) });
      } catch (error) {
        throw error instanceof InflowReturnFailedError ? error : fail(incomplete(error));
      }
      let proven: Awaited<ReturnType<typeof watch>>;
      try {
        proven = await watch(engine);
      } catch (error) {
        engine.stop();
        await engine.stopped;
        throw error instanceof InflowReturnFailedError ? error : fail(incomplete(error));
      }
      engine.stop();
      const stop = await engine.stopped;
      if (stop.outcome !== 'clean' || stop.halt !== undefined)
        throw fail(incomplete(new KernelStopError()));
      if (submitted !== proven.sent) throw fail({ reason: 'return-incomplete' });
      return { status: 'applied', signer, transfers, signerBalance: proven.balance };
    },
  };
};
