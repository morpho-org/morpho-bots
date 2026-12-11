import type { KernelConfig, KernelHostOptions, Validator } from '@repo/kernel';
import type { Address, Chain, Client, Hex, LocalAccount } from 'viem';

import { createLedgerStore } from '@repo/kernel';
import { join } from 'node:path';
import { BaseError, ContractFunctionRevertedError, ExecutionRevertedError, getAddress } from 'viem';

import type { Finality } from './kernel-chain';
import type { KernelSettings } from './kernel-settings';
import type { BotLogger } from './logger';
import type { RpcEndpoints } from './rpc-endpoint';

import { blocksFor } from './block-time';
import {
  FeeLimitError,
  FinalityBeyondWindowError,
  LaggingNodeError,
  NoCommitmentsError,
  NoTypedSignerError,
  PolicyViolationError,
  PreparedTransactionError,
  SignerAccountError,
  SignWithdrawnError,
} from './errors';
import { createKernelChain } from './kernel-chain';
import { createKernelEffects } from './kernel-effects';
import { DEFAULT_MAX_DATA_BYTES } from './policy';
import { rpcFailureCode } from './rpc-failure';
import { createAccountSigner } from './signer';

/**
 * How many native reservations the kernel's cap allows: one per nonce until its transaction
 * resolves, and one per act not yet at a nonce, each the per-transaction spend ceiling.
 */
export const TRANSACTION_KERNEL_RESERVATIONS = 4;
export const TRANSACTION_KERNEL_POLL_MS = 2_000;
/**
 * How far below the head blocks are retained; finality must lag less, or the kernel refuses to
 * start. Base's `safe` block lags 5 minutes while its batcher stalls.
 */
const REORG_WINDOW_MS = 10 * 60_000;
/** Mainnet's `finalized` block lags 64 to 95 blocks, so a 12s chain still keeps it inside. */
const MIN_REORG_DEPTH_BLOCKS = 128;

/** How many blocks below the head a kernel bot on `chain` retains. */
export const reorgDepthFor = (chain: Pick<Chain, 'id'>) =>
  blocksFor(REORG_WINDOW_MS, chain, MIN_REORG_DEPTH_BLOCKS);

/** Refuses a finality depth that the blocks {@link reorgDepthFor} keeps on `chain` cannot reach. */
export const assertFinalityInWindow = (chain: Pick<Chain, 'id'>, finality: Finality) => {
  if (typeof finality !== 'object') return;
  const window = reorgDepthFor(chain);
  if (finality.depth >= window)
    throw new FinalityBeyondWindowError(chain.id, finality.depth, window);
};

const ledgerPrefix = (chainId: number) => `kernel-${chainId}-`;
const LEDGER_SUFFIX = '.json';

/** The file in a state directory that holds the kernel ledger of `account` on `chainId`. */
export const kernelLedgerName = (chainId: number, account: Address) =>
  `${ledgerPrefix(chainId)}${account.toLowerCase()}${LEDGER_SUFFIX}`;

/**
 * The account whose ledger on `chainId` the file `name` holds, as {@link kernelLedgerName} names it.
 * @returns `undefined` when `name` is no kernel ledger on `chainId`.
 * @throws When `name` is named as a ledger on `chainId` but names no address.
 */
export const kernelLedgerAccount = (chainId: number, name: string) => {
  const prefix = ledgerPrefix(chainId);
  if (!name.startsWith(prefix) || !name.endsWith(LEDGER_SUFFIX)) return undefined;
  return getAddress(name.slice(prefix.length, -LEDGER_SUFFIX.length));
};

/** How old a simulation may be at the head, though never under 3 blocks on a slow chain. */
const MAX_SIM_LAG_MS = 6_000;
const MIN_SIM_LAG_BLOCKS = 3;
/** How long a nonce may stay uncertain before the kernel recovers, converted to each chain's blocks. */
const LATCH_BOUND_MS = 200_000;
const RECOVERY_BOUND_MS = 15 * 60_000;
const MAX_RECOVERY_ATTEMPTS = 3;
const MAX_DISPATCH_LAG_MS = 10_000;
/** Nothing a transaction-only bot signs creates a commitment, so nothing is ever stale-revoked. */
const REVOKE_AFTER_STALE_MS = 60 * 60_000;

const isRevert = (error: unknown) =>
  error instanceof ExecutionRevertedError || error instanceof ContractFunctionRevertedError;

const kernelErrorCode = (error: unknown) => {
  try {
    if (error instanceof FeeLimitError) return 'fee_limit';
    if (error instanceof PreparedTransactionError) return 'prepared_transaction_invalid';
    if (error instanceof PolicyViolationError) return 'policy_violation';
    if (error instanceof SignWithdrawnError) return 'sign_withdrawn';
    if (error instanceof NoTypedSignerError) return 'typed_sign_refused';
    if (error instanceof SignerAccountError) return 'signer_account';
    if (error instanceof LaggingNodeError) return 'lagging_node';
    if (error instanceof BaseError && error.walk(isRevert)) return 'reverted';
  } catch {
    return 'unknown';
  }
  return rpcFailureCode(error);
};

export type TransactionKernelLimits = Readonly<{
  chainId: number;
  targets: readonly Address[];
  /** The one outer selector the signer may call on `targets`. */
  selector: Hex;
  maxFeePerGasWei: bigint;
  maxSpendWei: bigint;
  maxGasLimit: bigint;
  /** How long a transaction may wait for inclusion before its nonce is stuck; see {@link blocksFor}. */
  stuckMs: number;
  /** How far below head a fact may have been read: see `KernelConfig.maxEvidenceAgeBlocks`. */
  maxEvidenceAgeBlocks: number;
}>;

/** A live kernel's options; the bot adds its graph's facts, requests and listeners. */
export type TransactionKernelOptions = Omit<
  KernelHostOptions,
  'id' | 'requests' | 'facts' | 'onActivity'
>;

/**
 * The kernel's configuration for an account that only calls `targets`, and only in ways `validator`
 * reads as creating no commitment.
 */
export const transactionKernelConfig = (
  limits: Pick<
    TransactionKernelLimits,
    'chainId' | 'targets' | 'maxSpendWei' | 'stuckMs' | 'maxEvidenceAgeBlocks'
  >,
  chain: Pick<Chain, 'id'>,
  { account, validator }: { account: Address; validator: Validator },
): KernelConfig => ({
  chainId: limits.chainId,
  account,
  validators: [validator],
  policy: { targets: [...limits.targets], recoveryTargets: [] },
  caps: { native: BigInt(TRANSACTION_KERNEL_RESERVATIONS) * limits.maxSpendWei },
  observedResources: [],
  feeReserve: limits.maxSpendWei,
  feePolicy: () => limits.maxSpendWei,
  maxSimLagBlocks: blocksFor(MAX_SIM_LAG_MS, chain, MIN_SIM_LAG_BLOCKS),
  maxEvidenceAgeBlocks: limits.maxEvidenceAgeBlocks,
  retiredRetentionBlocks: limits.maxEvidenceAgeBlocks,
  stuckBlocks: blocksFor(limits.stuckMs, chain),
  latchBoundBlocks: blocksFor(LATCH_BOUND_MS, chain),
  recoveryBoundMs: RECOVERY_BOUND_MS,
  revokeAfterStaleMs: REVOKE_AFTER_STALE_MS,
  maxRecoveryAttempts: MAX_RECOVERY_ATTEMPTS,
  maxDispatchLagMs: MAX_DISPATCH_LAG_MS,
});

/**
 * The live kernel for a transaction-only bot's account: its ledger under the settings' state
 * directory, chain reads and effects over viem, and every transaction it signs also checked by the
 * signer's policy, which pins `targets` and `selector`. It signs transactions only: its effects
 * have no typed signer, so they refuse typed data, as they refuse to materialize or release.
 */
export const transactionKernelSpec = (parameters: {
  settings: Omit<KernelSettings, 'journal'>;
  limits: Pick<
    TransactionKernelLimits,
    'targets' | 'selector' | 'stuckMs' | 'maxEvidenceAgeBlocks'
  >;
  validator: Validator;
  account: LocalAccount;
  chain: Chain;
  client: Client;
  endpoints: RpcEndpoints;
  effectTimeoutMs: number;
  logger: BotLogger;
}): Readonly<{ live: TransactionKernelOptions }> => {
  const { settings, account, client, logger, chain } = parameters;
  assertFinalityInWindow(chain, settings.finality);
  const limits: TransactionKernelLimits = {
    ...parameters.limits,
    chainId: chain.id,
    maxFeePerGasWei: settings.maxFeePerGasWei,
    maxSpendWei: settings.maxSpendWei,
    maxGasLimit: settings.maxGasLimit,
  };
  const signer = createAccountSigner({
    account,
    chain,
    endpoints: parameters.endpoints,
    policy: {
      chainId: limits.chainId,
      targets: [...limits.targets],
      selector: limits.selector,
      maxFeePerGasWei: limits.maxFeePerGasWei,
      maxSpendWei: limits.maxSpendWei,
      maxGasLimit: limits.maxGasLimit,
      maxDataBytes: DEFAULT_MAX_DATA_BYTES,
    },
    logger,
  });
  const live: TransactionKernelOptions = {
    config: transactionKernelConfig(limits, chain, {
      account: account.address,
      validator: parameters.validator,
    }),
    store: createLedgerStore(
      join(settings.stateDirectory, kernelLedgerName(limits.chainId, account.address)),
    ),
    chain: createKernelChain({
      client,
      account: account.address,
      finality: settings.finality,
      commitment: () => Promise.reject(new NoCommitmentsError([])),
    }),
    effects: createKernelEffects({
      client,
      signer,
      maxFeePerGasWei: limits.maxFeePerGasWei,
      maxGasLimit: limits.maxGasLimit,
      materialize: () => Promise.reject(new NoCommitmentsError([])),
      logger,
    }),
    enrollment: settings.enrollment,
    pollMs: TRANSACTION_KERNEL_POLL_MS,
    effectTimeoutMs: parameters.effectTimeoutMs,
    reorgDepth: reorgDepthFor(chain),
    onError: (source, error) => {
      const code = kernelErrorCode(error);
      logger[code === 'lagging_node' ? 'debug' : 'warn']('kernel.error', { source, code });
    },
  };
  return { live };
};
