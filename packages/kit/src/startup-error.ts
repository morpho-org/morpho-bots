import { JournalFailedError, JournalIoTimeoutError, JournalOverflowError } from '@repo/engine';

import {
  ContractNotDeployedError,
  FinalityBeyondWindowError,
  InsecureMorphoApiUrlError,
  InvalidBatchSizeError,
  InvalidJournalRunCapError,
  InvalidKernelSettingError,
  JournalFileError,
  MissingBuildIdentityError,
  NamedRpcSourceConfigError,
  SignerAccountError,
} from './errors';

type StartupCodes = ReadonlyArray<readonly [new (...args: never[]) => Error, string]>;

const KIT_CODES: StartupCodes = [
  [FinalityBeyondWindowError, 'invalid_config'],
  [InsecureMorphoApiUrlError, 'invalid_config'],
  [InvalidBatchSizeError, 'invalid_config'],
  [InvalidJournalRunCapError, 'invalid_config'],
  [InvalidKernelSettingError, 'invalid_config'],
  [MissingBuildIdentityError, 'invalid_config'],
  [NamedRpcSourceConfigError, 'invalid_config'],
  [ContractNotDeployedError, 'contract_not_deployed'],
  [JournalFileError, 'journal_failed'],
  [JournalFailedError, 'journal_failed'],
  [JournalIoTimeoutError, 'journal_failed'],
  [JournalOverflowError, 'journal_failed'],
  [SignerAccountError, 'signer_failed'],
];

/**
 * The `startup.error` line a bot writes when its startup throws, before its logger exists. Its code
 * is the first of the bot's `codes`, then kit's, whose class the error is an instance of, and it
 * never holds text read from the error: a config error can quote the env value it rejected, and a
 * transport error its RPC URL.
 */
export const startupErrorLine = (error: unknown, codes: StartupCodes = []) =>
  JSON.stringify({
    level: 'error',
    event: 'startup.error',
    code: [...codes, ...KIT_CODES].find(([type]) => error instanceof type)?.[1] ?? 'startup_failed',
  });
