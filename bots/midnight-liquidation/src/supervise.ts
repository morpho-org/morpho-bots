import type { ReportCommand } from '@repo/kernel';
import type { JournalRunCap, LiveLog, Logger } from '@repo/kit';

import { runnerFailure } from '@repo/kit';
import { tryCatch } from '@repo/utils';

const STOP_SIGNALS = ['SIGINT', 'SIGTERM'] as const;

/**
 * Requests the kernel's clean stop on SIGINT, SIGTERM, or the journal's run cap, drains the live log
 * once the kernel has stopped, and resolves to the exit code.
 */
export async function superviseKernelBot(
  running: Readonly<{
    stop: () => void;
    stopped: Promise<ReportCommand>;
    live: Pick<LiveLog, 'flush'>;
  }>,
  runCapReached: Promise<JournalRunCap>,
  { logger, shutdownFields }: { logger: Logger; shutdownFields: () => Record<string, unknown> },
): Promise<0 | 1> {
  let settled = false;
  const shutdown = (signal: NodeJS.Signals) => {
    logger.info('shutdown', { signal, ...shutdownFields() });
    running.stop();
  };
  for (const signal of STOP_SIGNALS) process.on(signal, shutdown);
  void runCapReached.then((cap) => {
    if (settled) return;
    logger.info('journal.capped', { ...cap, ...shutdownFields() });
    running.stop();
  });
  const stopped = await tryCatch(running.stopped);
  settled = true;
  for (const signal of STOP_SIGNALS) process.off(signal, shutdown);
  running.live.flush();
  if (stopped.error) {
    logger.error('runner.failed', runnerFailure(stopped.error));
    return 1;
  }
  const { outcome, reason, open } = stopped.data;
  const level = outcome === 'clean' ? 'info' : 'error';
  logger[level]('kernel.stopped', { outcome, reason, open });
  return outcome === 'clean' ? 0 : 1;
}
