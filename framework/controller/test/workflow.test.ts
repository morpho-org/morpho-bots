import type { KeyedWrite } from '@repo/engine';
import type { KernelActivity, KernelRequest, KernelState, StepSpec, Validator } from '@repo/kernel';

import { createGraph, createRunner, every, keyedLevel, latest } from '@repo/engine';
import { declareKernel, factId, latched } from '@repo/kernel';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';

import type { WorkflowEvent } from '../src';

import { act, declareWorkflow, factOf, kernelDomain } from '../src';
import { configFor, dryHosting, EXECUTOR, FEE, until } from './fixtures';

/** Each step spends `units` from a reserve, as a stage of a workflow that commits capacity would. */
const spender: Validator = {
  id: 'spender',
  version: 1,
  claims: (payload) => payload.kind === 'tx' && payload.to === EXECUTOR,
  read: () => ({
    ok: true,
    creates: [],
    exposes: [],
    carries: [],
    retires: [],
    consumes: { units: 1n },
  }),
  confirm: () => true,
};

const config = configFor(spender, { native: 8n * FEE, units: 4n });
const journal = {
  sink: { append: async () => undefined, finalize: async () => undefined },
  capacityBytes: 1_000_000,
} as const;

const step = (tag: string) => ({
  kind: 'tx' as const,
  payload: { kind: 'tx' as const, to: EXECUTOR, data: `0x${tag}`, value: 0n },
});

/** A two-stage workflow resting on what its key desires, on a dry kernel. */
const library = (hosting = dryHosting(config)) => {
  const g = createGraph('library');
  const writes = g.occurrences<KeyedWrite<string>>('desire.writes');
  const domain = kernelDomain('library');
  const desire = domain.fact(keyedLevel(g, 'desire', writes));
  const requests = g.node<KernelRequest>('workflow.requests');
  const kernel = declareKernel(g, {
    ...hosting,
    requests: [requests],
    facts: domain.facts(),
  });
  const workflow = declareWorkflow(g, 'workflow', {
    domain,
    state: kernel.nodes.state,
    facts: [desire],
    requests,
  });
  const advanced: WorkflowEvent[] = [];
  g.effect('workflow.log', {
    requests: { event: every(workflow.events) },
    handle: ({ value }) => void advanced.push(value),
  });
  const sent: KernelRequest[] = [];
  g.effect('workflow.sent', {
    requests: { request: every(requests) },
    handle: ({ value }) => void sent.push(value),
  });
  const notices: Extract<KernelActivity, { type: 'notice' }>[] = [];
  g.effect('workflow.notices', {
    requests: { activity: every(kernel.nodes.activity) },
    handle: ({ value }) =>
      void notices.push(...value.flatMap((a) => (a.type === 'notice' ? [a] : []))),
  });
  const runner = createRunner(g.build(), { now: () => 0, journal });
  const state = () => runner.read(kernel.nodes.state)!;
  const want = (value: string, expiry = 60_000) => {
    const head = runner.read(kernel.nodes.heads)!;
    runner.push(writes, {
      coverage: 'complete',
      entries: { k: value },
      basis: { block: head.number, blockHash: head.hash },
      expiry,
    });
  };
  const submit = ({
    intentId = 'k#run.0',
    steps = [step('01'), step('02')],
    validUntil,
  }: { intentId?: string; steps?: readonly StepSpec[]; validUntil?: number } = {}) => {
    const evidence = factOf(desire, runner.read(desire), 'k')!;
    runner.push(kernel.nodes.requests, {
      type: 'Submit',
      plan: act(domain, {
        intentId,
        steps,
        restsOn: [evidence],
        conflicts: {},
        ...(validUntil !== undefined && { validUntil }),
      }),
    });
  };
  return { runner, kernel, workflow, state, want, submit, advanced, sent, notices };
};

describe('the workflow library', () => {
  it('advances a parked stage once its decision reads the same after its own inclusion', async () => {
    const { runner, kernel, state, want, submit, advanced } = library();
    await kernel.start(runner);
    await until(() => state().lifecycle.kind === 'running', 'running');
    want('T');
    submit();
    await until(() => state().plans['k#run.0']?.phase === 'awaiting-advance', 'the first stage');
    const included = state().plans['k#run.0']!.lastInclusion!;
    expect(advanced).toStrictEqual([]);
    await until(() => (runner.read(kernel.nodes.heads)?.number ?? 0) >= included, 'the head');
    want('T');
    await until(() => state().plans['k#run.0'] === undefined, 'the second stage');
    expect(advanced).toStrictEqual([{ intentId: 'k#run.0', stage: 1, block: included }]);
    expect(state().observations).toStrictEqual({});
    await runner.abandon();
  });

  it('holds what it reads of a parked plan, never the kernel state', async () => {
    const { runner, kernel, workflow, state, want, submit } = library();
    await kernel.start(runner);
    await until(() => state().lifecycle.kind === 'running', 'running');
    want('T');
    submit();
    await until(() => state().plans['k#run.0']?.phase === 'awaiting-advance', 'the first stage');
    const plan = state().plans['k#run.0']!;
    const held = runner.read(workflow.state)!;
    expect(Object.keys(held).toSorted()).toStrictEqual(['accepting', 'facts', 'parked', 'sent']);
    expect(held.parked).toStrictEqual([
      {
        intentId: plan.intentId,
        cursor: plan.cursor,
        evidence: plan.evidence,
        lastInclusion: plan.lastInclusion,
      },
    ]);
    await runner.abandon();
  });

  it('carries the validity its decision was made with into the stage it advances', async () => {
    const { runner, kernel, state, want, submit, sent } = library();
    await kernel.start(runner);
    await until(() => state().lifecycle.kind === 'running', 'running');
    want('T');
    submit({ validUntil: 50_000 });
    await until(() => state().plans['k#run.0']?.phase === 'awaiting-advance', 'the first stage');
    const included = state().plans['k#run.0']!.lastInclusion!;
    await until(() => (runner.read(kernel.nodes.heads)?.number ?? 0) >= included, 'the head');
    want('T');
    await until(() => sent.length === 1, 'the advance');
    expect(sent[0]).toMatchObject({ type: 'Advance', validUntil: 50_000, notAfter: 50_000 });
    await runner.abandon();
  });

  it('advances again once evidence that expired before its advance is renewed', async () => {
    const { runner, kernel, state, want, submit, advanced } = library();
    await kernel.start(runner);
    await until(() => state().lifecycle.kind === 'running', 'running');
    want('T');
    submit();
    await until(() => state().plans['k#run.0']?.phase === 'awaiting-advance', 'the first stage');
    const included = state().plans['k#run.0']!.lastInclusion!;
    await until(() => (runner.read(kernel.nodes.heads)?.number ?? 0) >= included, 'the head');
    const head = runner.read(kernel.nodes.heads)!.number;
    want('T', -1);
    await until(() => advanced.length === 1, 'the stalled advance');
    expect(state().plans['k#run.0']?.phase).toBe('awaiting-advance');
    expect(runner.read(kernel.nodes.heads)!.number).toBe(head);
    want('T', 60_000);
    await until(() => state().plans['k#run.0'] === undefined, 'the second stage');
    expect(advanced).toHaveLength(2);
    await runner.abandon();
  });

  it('advances again on the same reading once the kernel that stalled it accepts new work', async () => {
    const hosting = dryHosting(config);
    const { chain } = hosting;
    const unanswered = step('03');
    let lost: string | undefined;
    let dropped = false;
    const { runner, kernel, state, want, submit, sent, notices } = library({
      ...hosting,
      effects: {
        ...chain.effects,
        signTx: async (payload, candidate, guard) => {
          const signed = await chain.effects.signTx(payload, candidate, guard);
          if (signed !== 'capped' && payload.data === unanswered.payload.data) lost ??= signed.raw;
          return signed;
        },
        broadcast: async (raw, guard) => {
          if (dropped || raw !== lost || !guard.mayAct())
            return chain.effects.broadcast(raw, guard);
          dropped = true;
          throw new Error('the connection dropped after the write');
        },
      },
    });
    await kernel.start(runner);
    await until(() => state().lifecycle.kind === 'running', 'running');
    want('T');
    submit();
    submit({ intentId: 'j#run.0', steps: [unanswered] });
    await until(() => latched(state()), 'the latch');
    chain.mine();
    await until(() => state().plans['k#run.0']?.phase === 'awaiting-advance', 'the first stage');
    const included = state().plans['k#run.0']!.lastInclusion!;
    await until(() => (runner.read(kernel.nodes.heads)?.number ?? 0) >= included, 'the head');
    want('T');
    const answers = () => notices.filter(({ intentId }) => intentId === 'k#run.0');
    await until(() => answers().length === 2, 'the stalled advance');
    expect(answers()).toStrictEqual([
      { type: 'notice', intentId: 'k#run.0', notice: 'admitted' },
      { type: 'notice', intentId: 'k#run.0', notice: 'stalled', reason: 'latched' },
    ]);
    chain.height += config.stuckBlocks;
    await until(() => !latched(state()), 'the latch to clear');
    expect(answers()).toStrictEqual([
      { type: 'notice', intentId: 'k#run.0', notice: 'admitted' },
      { type: 'notice', intentId: 'k#run.0', notice: 'stalled', reason: 'latched' },
      { type: 'notice', intentId: 'k#run.0', notice: 'advanced' },
    ]);
    expect(sent).toStrictEqual([sent[0], sent[0]]);
    await runner.abandon();
  });

  it('leaves a stage parked once its decision moved, so publication is never authorized', async () => {
    const { runner, kernel, state, want, submit, advanced } = library();
    await kernel.start(runner);
    await until(() => state().lifecycle.kind === 'running', 'running');
    want('T');
    submit();
    await until(() => state().plans['k#run.0']?.phase === 'awaiting-advance', 'the first stage');
    want('T2');
    await sleep(50);
    expect(advanced).toStrictEqual([]);
    expect(state().plans['k#run.0']?.phase).toBe('awaiting-advance');
    expect(state().nonces).not.toHaveProperty('1');
    await runner.abandon();
  });

  it('forgets a fact whose node becomes unavailable, so no advance rests on its last value', async () => {
    const dry = library();
    await dry.kernel.start(dry.runner);
    await until(() => dry.state().lifecycle.kind === 'running', 'running');
    dry.want('T');
    dry.submit();
    await until(
      () => dry.state().plans['k#run.0']?.phase === 'awaiting-advance',
      'the first stage',
    );
    const parked = dry.state();
    const included = parked.plans['k#run.0']!.lastInclusion!;
    await until(
      () => (dry.runner.read(dry.kernel.nodes.heads)?.number ?? 0) >= included,
      'the head',
    );
    const head = dry.runner.read(dry.kernel.nodes.heads)!;
    await dry.runner.abandon();
    const g = createGraph('outage');
    const writes = g.occurrences<KeyedWrite<string>>('read.writes');
    const read = keyedLevel(g, 'read', writes);
    const gate = g.level<true>('gate');
    const domain = kernelDomain('outage');
    const desire = domain.fact(
      g.map('desire', {
        reads: { read: latest(read), gate: latest(gate) },
        compute: (v) => v.read,
      }),
    );
    const kernelState = g.level<KernelState>('kernel.state');
    const requests = g.node<KernelRequest>('requests');
    declareWorkflow(g, 'workflow', { domain, state: kernelState, facts: [desire], requests });
    const sent: KernelRequest[] = [];
    g.effect('sent', {
      requests: { request: every(requests) },
      handle: ({ value }) => void sent.push(value),
    });
    const runner = createRunner(g.build(), { now: () => 0 });
    runner.push(gate, { value: true, basis: 0 });
    runner.push(writes, {
      coverage: 'complete',
      entries: { k: 'T' },
      basis: { block: head.number, blockHash: head.hash },
      expiry: 60_000,
    });
    runner.push(gate, { status: 'failed', reason: 'read' });
    runner.push(kernelState, { value: parked, basis: 0 });
    expect(sent).toHaveLength(0);
    runner.push(gate, { value: true, basis: 1 });
    expect(sent).toMatchObject([{ type: 'Advance', intentId: 'k#run.0' }]);
    await runner.abandon();
  });

  it('keeps / in a fact key after its registered node separator', () => {
    expect(factId('desire', 'k/open')).toBe('desire/k/open');
  });
});
