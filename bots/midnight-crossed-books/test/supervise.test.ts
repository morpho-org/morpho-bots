import type { Logger } from '@repo/kit';

import { GraphFailedError } from '@repo/engine';
import { until } from '@repo/engine/testing';
import { createJournalFileSink, readJournalFile } from '@repo/kit';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { superviseKernelBot } from '../src/supervise';
import { startBot } from './scenario/bot';

const temporary: string[] = [];
afterEach(async () => {
  for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true });
});

describe('superviseKernelBot', () => {
  it('stops the bot cleanly once its journal reaches the run cap', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'crossed-books-cap-'));
    temporary.push(directory);
    const runCapBytes = 32 * 1024;
    const journal = await createJournalFileSink({
      directory,
      graph: 'midnight-crossed-books',
      build: { revision: 'f0f0f0', imageTag: 'cap-test' },
      capacityBytes: 1_000_000,
      runCapBytes,
    });
    const bot = await startBot({ journal: journal.journal });
    await until(() => bot.state().lifecycle.kind === 'running', 'the kernel running');
    const log = () => {};
    const logger: Logger = { debug: log, info: log, warn: log, error: log };
    const flush = vi.spyOn(bot.live, 'flush');
    bot.mining(true);

    const exitCode = await superviseKernelBot(bot, journal.runCapReached, logger);
    bot.mining(false);

    expect(exitCode).toBe(0);
    await expect(bot.stopped).resolves.toMatchObject({ outcome: 'clean' });
    expect((await stat(journal.path)).size).toBeGreaterThanOrEqual(runCapBytes);
    expect((await Array.fromAsync(readJournalFile(journal.path))).at(-1)).toMatchObject({
      status: 'clean',
    });
    expect(flush.mock.calls).toStrictEqual([[]]);
  }, 30_000);

  it('logs a fixed code and no error text when the runner fails, and drains its live log', async () => {
    const secret = 'canary-credential-0123';
    const url = 'https://rpc.example/v2/abcdef';
    const Leaky = { [`Leaky${secret}`]: class extends Error {} }[`Leaky${secret}`];
    const thrown = new Leaky(`${url} rejected ${secret}`);
    thrown.name = `${url}${secret}`;
    const lines: unknown[] = [];
    const log = (event: string, fields?: unknown) => void lines.push({ event, fields });
    const flush = vi.fn();
    const logger: Logger = { debug: log, info: log, warn: log, error: log };

    const exitCode = await superviseKernelBot(
      {
        stop: () => {},
        live: { flush },
        stopped: Promise.reject(new GraphFailedError('resolutions.prepare', undefined, thrown)),
      },
      new Promise(() => {}),
      logger,
    );

    expect(exitCode).toBe(1);
    expect(flush.mock.calls).toStrictEqual([[]]);
    expect(lines).toContainEqual(
      expect.objectContaining({ fields: expect.objectContaining({ code: 'graph_failed' }) }),
    );
    expect(JSON.stringify(lines)).not.toContain(secret);
    expect(JSON.stringify(lines)).not.toContain('rpc.example');
  });
});
