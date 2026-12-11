import type { KeyedWrite } from '@repo/engine';
import type { KernelActivity, KernelRequest, KernelState } from '@repo/kernel';
import type { Address } from 'viem';

import { kernelDomain } from '@repo/controller';
import { createGraph, createRunner, emitTo, every } from '@repo/engine';
import { describe, expect, test } from 'vitest';

import type { FundingValue } from '../../../src/application/engine/world';

import {
  declareFundingActs,
  declareFundingFacts,
} from '../../../src/infrastructure/engine/funding-acts';

const START = Date.UTC(2026, 11, 1);
const maker: Address = '0x1111111111111111111111111111111111111111';
const loanToken: Address = '0x3333333333333333333333333333333333333333';

type Submitted = Extract<KernelRequest, { type: 'Submit' }>['plan'];
type Nonces = KernelState['nonces'];

/** A nonce holding an earlier run's funding transfer, unresolved or resolved at `block`. */
const fundingNonce = (block?: number): Nonces => ({
  0: {
    nonce: 0,
    candidates: [{ writes: ['quoter:funding'] }],
    ...(block !== undefined && {
      resolution: { block, blockHash: '0x01', winner: null, success: true, confirmed: true },
    }),
    lastActionHead: 1,
    openedAt: START,
  } as unknown as Nonces[number],
});

const harness = () => {
  const g = createGraph('funding-acts');
  const domain = kernelDomain('quoter');
  const { writes, world, decisions, desires } = declareFundingFacts(g, domain, {
    mode: 'return',
    minimumReturnAssets: 1n,
  });
  const kernel = g.level<KernelState>('kernel');
  const activity = g.occurrences<readonly KernelActivity[]>('activity');
  const gate = g.occurrences<true>('gate');
  const requests = g.node<KernelRequest>('requests');
  const events = g.node<{ type: string }>('events');
  declareFundingActs(g, {
    runId: 'run',
    domain,
    targets: { mode: 'return', chainId: 8453, maker, loanToken },
    world,
    decisions,
    desires,
    kernel,
    activity,
    gate,
    requests,
    events: events as never,
    dry: false,
  });
  const reads = g.occurrences<KeyedWrite<FundingValue>>('reads');
  g.fold('read.writes', {
    reads: { read: every(reads) },
    emits: [writes],
    initial: null,
    applyInput: (state, { value }) => ({ state, emit: [emitTo(writes, value)] }),
  });
  const submitted = g.fold('seen.submits', {
    reads: { request: every(requests) },
    initial: [] as Submitted[],
    applyInput: (seen, { value }) => ({
      state: value.type === 'Submit' ? [...seen, value.plan] : seen,
    }),
  });
  domain.facts();

  const runner = createRunner(g.build(), { now: () => START });
  const read = (block: number) =>
    runner.push(reads, {
      coverage: 'complete',
      entries: {
        funding: { cash: { ok: true, value: { cashBalance: 30n } }, startupPending: false },
      },
      basis: { block, blockHash: `0x${block.toString(16).padStart(64, '0')}` },
      expiry: START + 60_000,
    } satisfies KeyedWrite<FundingValue>);
  const kernelHas = (nonces: Nonces, head = 100) =>
    runner.push(kernel, {
      value: {
        lifecycle: { kind: 'running' },
        head: { number: head },
        now: START,
        entries: {},
        plans: {},
        nonces,
        conflictMarks: {},
      } as unknown as KernelState,
      basis: { block: 100 },
    });
  kernelHas({});
  runner.push(gate, true);
  return { read, kernelHas, submits: () => runner.read(submitted)! };
};

describe('the funding policy', () => {
  test("acts only on a read at or after a funding nonce's outcome, even once the kernel prunes it", () => {
    const funding = harness();
    funding.kernelHas(fundingNonce());
    funding.read(100);
    expect(funding.submits()).toHaveLength(0);

    funding.kernelHas(fundingNonce(101));
    expect(funding.submits()).toHaveLength(0);
    funding.kernelHas({});
    expect(funding.submits()).toHaveLength(0);

    funding.read(101);
    expect(funding.submits()).toMatchObject([{ basisBlock: 101 }]);
  });

  test('acts only on a read at the head a funding nonce vanished at, when its outcome went unseen', () => {
    const funding = harness();
    funding.kernelHas(fundingNonce());
    funding.read(100);
    funding.kernelHas({}, 105);
    expect(funding.submits()).toHaveLength(0);

    funding.read(104);
    expect(funding.submits()).toHaveLength(0);
    funding.read(105);
    expect(funding.submits()).toMatchObject([{ basisBlock: 105 }]);
  });
});
