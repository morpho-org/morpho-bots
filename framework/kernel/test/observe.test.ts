import type { Keyed, KeyedWrite, NodeRecord } from '@repo/engine';

import { createGraph, createRunner, keyedLevel } from '@repo/engine';
import { describe, expect, it } from 'vitest';

import type { KernelEvent, Observation } from '../src';

import { observeActivity, observeNode, observeRequest, OBSERVING } from '../src/observe';
import { ABSENT } from '../src/types';
import { liquidationPlan } from './fixtures';
import { Harness } from './harness';

const NODE = 'positions';
const BASIS = { block: 1, blockHash: '0x1a' };

const record = (keyed: Keyed<unknown>): NodeRecord<Keyed<unknown>> => ({
  status: 'present',
  value: keyed,
});

/** A keyed level fed through the engine, never started, so no expiry wakes it. */
const level = () => {
  const g = createGraph('observe');
  const writes = g.occurrences<KeyedWrite<unknown>>(`${NODE}.writes`);
  const node = keyedLevel(g, NODE, writes);
  const runner = createRunner(g.build());
  return (change: KeyedWrite<unknown>) => {
    runner.push(writes, change);
    return runner.read(node)!;
  };
};

/** Observe after a plan resting on `keys` was submitted and admitted, so it keeps hearing them. */
const subscribed = (keys: readonly string[], keyed: Keyed<unknown>) => {
  const seeded = observeNode(OBSERVING, NODE, record(keyed)).state;
  const submit: KernelEvent = {
    type: 'Submit',
    plan: liquidationPlan('liq', {
      evidence: keys.map((key) => ({ id: `${NODE}/${key}`, version: ABSENT, basis: BASIS })),
    }),
  };
  const { state, request } = observeRequest(seeded, submit);
  const admitted = observeActivity(state, [
    { type: 'notice', intentId: 'liq', notice: 'admitted' },
  ]);
  return { state: admitted, request };
};

const seeds = (request: KernelEvent) =>
  request.type === 'Submit' ? (request.observations ?? []) : [];

describe('the observations a fact node yields', () => {
  it('reports a key whose expiry moved though its version did not', () => {
    const write = level();
    const first = write({ coverage: 'complete', entries: { a: 1 }, basis: BASIS });
    const second = write({
      coverage: 'complete',
      entries: { a: 1 },
      basis: BASIS,
      expiry: 9,
    });
    const { state } = observeNode(OBSERVING, NODE, record(first));
    const { changes } = observeNode(state, NODE, record(second));
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ id: `${NODE}/a`, expiry: 9 });
  });

  it('carries the expiry of a key read as gone', () => {
    const keyed = level()({
      coverage: 'carried',
      entries: {},
      absent: ['a'],
      basis: BASIS,
      expiry: 7,
    });
    const { changes } = observeNode(OBSERVING, NODE, record(keyed));
    expect(changes).toStrictEqual([{ id: `${NODE}/a`, version: ABSENT, expiry: 7 }]);
  });

  it('seeds a submission with the expiry of an absence only a complete read implies', () => {
    const keyed = level()({
      coverage: 'complete',
      entries: {},
      basis: BASIS,
      expiry: 100,
      empty: true,
    });
    const { request } = subscribed(['never'], keyed);
    expect(seeds(request)).toStrictEqual<Observation[]>([
      { id: `${NODE}/never`, version: ABSENT, expiry: 100 },
    ]);
  });

  it('tells a subscribed key it never carried when its implied absence moves, gains or loses an expiry', () => {
    const empty = { coverage: 'complete', entries: {}, basis: BASIS, empty: true } as const;
    const write = level();
    const { state } = subscribed(['never'], write(empty));
    const id = `${NODE}/never`;
    const gained = observeNode(state, NODE, record(write({ ...empty, expiry: 100 })));
    expect(gained.changes).toStrictEqual([{ id, version: ABSENT, expiry: 100 }]);
    const moved = observeNode(gained.state, NODE, record(write({ ...empty, expiry: 40 })));
    expect(moved.changes).toStrictEqual([{ id, version: ABSENT, expiry: 40 }]);
    const lost = observeNode(moved.state, NODE, record(write(empty)));
    expect(lost.changes).toStrictEqual([{ id, version: ABSENT }]);
  });

  it('reports every key unavailable while the node itself failed, as a failed whole-node input leaves it', () => {
    const keyed = level()({
      coverage: 'complete',
      entries: { a: 1 },
      basis: BASIS,
      expiry: 9,
    });
    const { state } = observeNode(OBSERVING, NODE, record(keyed));
    const { changes } = observeNode(state, NODE, { status: 'failed' });
    expect(changes).toStrictEqual([{ id: `${NODE}/a`, unavailable: 'failed' }]);
  });
});

describe('the requests observe forwards to the kernel', () => {
  const plan = (evidence: unknown) => ({ ...liquidationPlan('odd'), evidence }) as never;

  it.each([
    ['evidence that is not a list', { type: 'Submit', plan: plan({}) }],
    ['a null fact', { type: 'Submit', plan: plan([null]) }],
    ['a fact whose id is not a string', { type: 'Submit', plan: plan([{ id: 3 }]) }],
    [
      'a fact that names no basis',
      { type: 'Submit', plan: plan([{ id: `${NODE}/a`, version: 'v' }]) },
    ],
    [
      'observations that are not a list',
      { type: 'Submit', plan: liquidationPlan('odd'), observations: 'x' },
    ],
  ])('forwards a submission with %s unseeded, holding its place for its refusal', (_, request) => {
    const next = observeRequest(OBSERVING, request as unknown as KernelEvent);
    expect(next.request).toStrictEqual(request);
    expect(next.state.subscriptions).toStrictEqual([
      { intentId: 'odd', facts: [], admitted: false },
    ]);
  });

  it.each([
    ['a null plan', { type: 'Submit', plan: null }],
    [
      'an intent id that is not a string',
      { type: 'Submit', plan: { ...liquidationPlan('odd'), intentId: 7 } },
    ],
    ['a null fact', { type: 'Advance', intentId: 'p', stage: 1, evidence: [null] }],
  ])('forwards a request with %s as it came, subscribing nothing', (_, request) => {
    const next = observeRequest(OBSERVING, request as unknown as KernelEvent);
    expect(next.request).toStrictEqual(request);
    expect(next.state).toStrictEqual(OBSERVING);
  });

  it.each([
    ['not a record', null],
    ['a chain event', { type: 'Head', number: 1, hash: '0x1' }],
    ['an observation batch', { type: 'Observed', observations: [] }],
  ])('turns a request that is %s into an alarm', (_, request) => {
    const next = observeRequest(OBSERVING, request as unknown as KernelEvent);
    expect(next.request).toStrictEqual({ type: 'Alarm', reason: 'malformed request ignored' });
    expect(next.state).toBe(OBSERVING);
  });

  it("answers a malformed submission's refusal without ending a later one's subscription", () => {
    const keyed = level()({ coverage: 'complete', entries: { a: 1 }, basis: BASIS });
    const seeded = observeNode(OBSERVING, NODE, record(keyed)).state;
    const malformed = observeRequest(seeded, { type: 'Submit', plan: plan([null]) }).state;
    const valid = plan([{ id: `${NODE}/a`, version: 'v', basis: BASIS }]);
    const both = observeRequest(malformed, { type: 'Submit', plan: valid }).state;
    const answered = observeActivity(both, [
      { type: 'notice', intentId: 'odd', notice: 'refused', code: 'malformed', reason: 'x' },
      { type: 'notice', intentId: 'odd', notice: 'admitted' },
    ]);
    expect(answered.subscriptions).toStrictEqual([
      { intentId: 'odd', facts: [`${NODE}/a`], admitted: true },
    ]);
  });
});

describe('the request observe judges is the one the kernel reads', () => {
  it('seeds a submission whose malformed field the clone drops, so no fact reading of its own is admitted', () => {
    const h = new Harness().start();
    const basis = { block: h.block, blockHash: h.hash(h.block) };
    const fact = { id: `${NODE}/a`, version: 'v', basis };
    const plan = Object.defineProperty(liquidationPlan('odd', { evidence: [fact] }), 'decision', {
      value: 'not a record',
      enumerable: false,
    });
    const forged = [{ id: fact.id, version: 'v' }];
    const { request } = observeRequest(OBSERVING, { type: 'Submit', plan, observations: forged });
    h.send(request);
    expect(h.notices('odd')).toStrictEqual(['refused']);
    expect(h.commands('simulate')).toHaveLength(0);
  });

  it('turns a submission whose type the clone drops into an alarm, holding no answer slot for it', () => {
    const keyed = level()({ coverage: 'complete', entries: { a: 1 }, basis: BASIS });
    const seeded = observeNode(OBSERVING, NODE, record(keyed)).state;
    const fact = { id: `${NODE}/a`, version: 'v', basis: BASIS };
    const untyped = Object.defineProperty(
      { plan: liquidationPlan('odd', { evidence: [fact] }) },
      'type',
      { value: 'Submit', enumerable: false },
    );
    const dropped = observeRequest(seeded, untyped as never);
    expect(dropped.request).toStrictEqual({ type: 'Alarm', reason: 'malformed request ignored' });
    expect(dropped.state).toBe(seeded);
    const valid = { type: 'Submit', plan: liquidationPlan('odd', { evidence: [fact] }) } as const;
    const next = observeRequest(dropped.state, valid).state;
    const admitted = observeActivity(next, [
      { type: 'notice', intentId: 'odd', notice: 'admitted' },
    ]);
    expect(admitted.subscriptions).toStrictEqual([
      { intentId: 'odd', facts: [fact.id], admitted: true },
    ]);
  });

  it('forwards a request it cannot clone as it came, for the kernel to refuse', () => {
    const request = { type: 'Submit', plan: { ...liquidationPlan('odd'), witness: () => 0 } };
    const next = observeRequest(OBSERVING, request as never);
    expect(next.request).toBe(request);
    expect(next.state.subscriptions).toStrictEqual([
      { intentId: 'odd', facts: [], admitted: false },
    ]);
  });
});
