import type { ReportCommand } from '@repo/kernel';

import {
  GraphFailedError,
  JournalFailedError,
  JournalIoTimeoutError,
  JournalOverflowError,
  RunnerFinalizationError,
} from '@repo/engine';

export type RunnerFailure = Readonly<{
  code: 'graph_failed' | 'journal_failed' | 'runner_failed';
  origin?: string;
  outcome?: ReportCommand['outcome'];
  reason?: string;
  open?: ReportCommand['open'];
  /** The journal also failed while the runner stopped. */
  journalFailed?: true;
}>;

/**
 * The fields of a `runner.failed` line for a runner that stopped with `error`. They hold a code the
 * error's class selects, the failing node and the kernel's report, and never text read from the
 * error, which whoever threw it controls.
 */
export const runnerFailure = (error: unknown): RunnerFailure => {
  if (error instanceof RunnerFinalizationError)
    return { ...runnerFailure(error.runnerError), journalFailed: true };
  if (error instanceof GraphFailedError) {
    const report = error.stop as ReportCommand | undefined;
    return {
      code: 'graph_failed',
      origin: error.origin,
      ...(report && { outcome: report.outcome, reason: report.reason, open: report.open }),
    };
  }
  const journal =
    error instanceof JournalFailedError ||
    error instanceof JournalIoTimeoutError ||
    error instanceof JournalOverflowError;
  return { code: journal ? 'journal_failed' : 'runner_failed' };
};
