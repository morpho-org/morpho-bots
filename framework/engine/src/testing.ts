import { setTimeout as sleep } from 'node:timers/promises';

import type { Graph } from './graph';
import type { RunnerOptions } from './runner';

import { layout } from './core';

export { graphMarkdown } from './graph-markdown';

type Journal = NonNullable<RunnerOptions['journal']>;

/** What a graph was built into, for tests that pin it; the layout is not API and may change. */
export const layoutOf = (graph: Graph) => graph[layout];

export const until = async (done: () => boolean, what: string, ms = 20_000) => {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
};

export const discardingJournal: Journal = {
  sink: { append: async () => {}, finalize: async () => {} },
  capacityBytes: 1_000_000,
};

/** A journal that discards its entries and keeps how it was finalized. */
export const recordingJournal = () => {
  const finalized: (Readonly<{ clean?: boolean }> | undefined)[] = [];
  const journal: Journal = {
    sink: {
      append: async () => {},
      finalize: async (_signal, result) => {
        finalized.push(result);
      },
    },
    capacityBytes: 1_000_000,
  };
  return { journal, finalized };
};
