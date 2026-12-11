import { GraphFailedError, JournalOverflowError, RunnerFinalizationError } from '@repo/engine';
import { describe, expect, it } from 'vitest';

import { runnerFailure } from '../src/runner-failure';

const SECRET = 'canary-credential-0123';
const URL = 'https://rpc.example/v2/abcdef';

/** A thrown value whose message, name and constructor name all carry a credential and a URL. */
const poisoned = () => {
  const Leaky = { [`Leaky${SECRET}`]: class extends Error {} }[`Leaky${SECRET}`];
  const error = new Leaky(`${URL} rejected ${SECRET}`);
  error.name = `${URL}${SECRET}`;
  return error;
};

describe('runnerFailure', () => {
  it.each([
    ['a node failed', new GraphFailedError('books', undefined, poisoned()), 'graph_failed'],
    ['the journal failed', new JournalOverflowError(1), 'journal_failed'],
    [
      'the runner and its journal failed',
      new RunnerFinalizationError(poisoned(), poisoned()),
      'runner_failed',
    ],
    ['anything else threw', poisoned(), 'runner_failed'],
    ['a non-error was thrown', `${URL} ${SECRET}`, 'runner_failed'],
  ])('names a fixed code and no error text when %s', (_, error, code) => {
    const fields = runnerFailure(error);
    expect(fields.code).toBe(code);
    const text = JSON.stringify(fields);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('rpc.example');
  });

  it("keeps a graph failure's node and the kernel's report", () => {
    const report = { type: 'Report', outcome: 'halted', reason: 'books failed', open: 0 };
    expect(runnerFailure(new GraphFailedError('books', report, poisoned()))).toMatchObject({
      code: 'graph_failed',
      origin: 'books',
      outcome: 'halted',
    });
  });

  it("keeps a failed node's fields when its journal also failed to finalize", () => {
    const failed = new GraphFailedError('books', undefined, poisoned());
    expect(runnerFailure(new RunnerFinalizationError(failed, poisoned()))).toMatchObject({
      code: 'graph_failed',
      origin: 'books',
      journalFailed: true,
    });
  });
});
