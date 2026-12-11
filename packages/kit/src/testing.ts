import type { JournalEntry, Stamp } from '@repo/engine';
import type { KernelActivity, LedgerStore, Notice, Refusal, Validator } from '@repo/kernel';
import type { FakeChain } from '@repo/kernel/testing';
import type { Address } from 'viem';

import { BaseError, encodeErrorResult, RpcRequestError } from 'viem';
import { base } from 'viem/chains';

import type { Logger } from './logger';
import type { TransactionKernelOptions } from './transaction-kernel';

import { TRANSACTION_KERNEL_RESERVATIONS, transactionKernelConfig } from './transaction-kernel';

type Level = keyof Logger;
type Line = Readonly<{ level: Level; event: string; fields: Record<string, unknown> }>;

const MAX_SPEND_WEI = 10n ** 16n;

/**
 * A logger that keeps every line, level included, and throws on the event `failsOn` names, as a
 * broken transport would. Test-only, as `@repo/kit/testing`.
 */
export const recordLogs = (
  failsOn: () => Readonly<{ on?: string; error?: Error }> = () => ({}),
) => {
  const lines: Line[] = [];
  const at =
    (level: Level) =>
    (event: string, fields: Record<string, unknown> = {}) => {
      const { on, error } = failsOn();
      if (event === on) throw error ?? new Error(`the logger failed on ${event}`);
      lines.push({ level, event, fields });
    };
  const logger: Logger = {
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
  };
  return { lines, logger };
};

/** How a scenario hosts its kernel over a fake chain, for a bot whose settings carry the config. */
export const scenarioHost = (chain: FakeChain, store: LedgerStore) => ({
  store,
  chain,
  effects: chain.effects,
  pollMs: 5,
  effectTimeoutMs: 1_000,
  reorgDepth: 16,
  onError: () => {},
});

/** The kernel's native cap holds `reservations` sends, so pass the bot's `maxReservations`. */
export const scenarioHosting = ({
  chain,
  store,
  account,
  targets,
  validator,
  enrollment = 'enrolling',
  reservations = TRANSACTION_KERNEL_RESERVATIONS,
}: Readonly<{
  chain: FakeChain;
  store: LedgerStore;
  account: Address;
  targets: readonly Address[];
  validator: Validator;
  enrollment?: TransactionKernelOptions['enrollment'];
  reservations?: number;
}>) => {
  const limits = {
    chainId: base.id,
    targets,
    maxSpendWei: MAX_SPEND_WEI,
    stuckMs: 10_000,
    maxEvidenceAgeBlocks: 64,
  };
  return {
    ...scenarioHost(chain, store),
    config: {
      ...transactionKernelConfig(limits, base, { account, validator }),
      caps: { native: BigInt(reservations) * MAX_SPEND_WEI },
    },
    enrollment,
  };
};

type LiveLine = Readonly<{ event: string; fields: Record<string, unknown> }>;
type GraphNode = Readonly<{ id: string; by: string; shape: string }>;
type LiveGraph = Readonly<{
  format: number;
  nodes: GraphNode[];
  operators: Readonly<{ id: string; reads: { node: string; mode: string }[]; emits?: string[] }>[];
  effects: Readonly<{ id: string; requests: string[]; samples: string[]; results?: string }>[];
}>;
/** A step as a reader rebuilds it: its stamp, and the nodes it wrote in the order written. */
export type WrittenStep = Stamp & Readonly<{ nodes: readonly string[] }>;

/** The last whole `live.graph` in `lines`, its parts joined in order. */
export const liveGraph = (lines: readonly LiveLine[]) => {
  const parts = lines.filter((line) => line.event === 'live.graph').map((line) => line.fields);
  const last = parts.findLast((part) => part.last === true);
  if (!last) return undefined;
  const joined: LiveGraph = {
    format: last.format as number,
    nodes: [],
    operators: [],
    effects: [],
  };
  for (const part of parts.filter((part) => part.graph === last.graph)) {
    joined.nodes.push(...(part.nodes as LiveGraph['nodes']));
    joined.operators.push(...(part.operators as LiveGraph['operators']));
    joined.effects.push(...(part.effects as LiveGraph['effects']));
  }
  return joined;
};

/** Every step `live.flow` lines name, each node by the id `graph` gives its index. */
export const liveSteps = (lines: readonly LiveLine[], graph = liveGraph(lines)) =>
  lines
    .filter((line) => line.event === 'live.flow')
    .flatMap(({ fields }) => {
      let at = fields.t0 as number;
      return (fields.steps as [number, number[], ...(number | string)[]][]).flatMap(
        ([seq, deltas, ...nodes]) =>
          deltas.map((delta, offset): WrittenStep => {
            at += delta;
            return {
              seq: seq + offset,
              at,
              nodes: nodes.map((node) =>
                typeof node === 'number' ? graph!.nodes[node]!.id : node,
              ),
            };
          }),
      );
    });

/** Every step a journal holds, with the nodes its writes and derived writes name, as observed. */
export const journaledSteps = (entries: readonly JournalEntry[]) =>
  entries.flatMap((entry): WrittenStep[] =>
    entry.kind === 'step'
      ? [
          {
            ...entry.stamp,
            nodes: [...new Set([...entry.writes, ...entry.derived].map((write) => write.node))],
          },
        ]
      : [],
  );

export const TX_KEY = '0xmarket:0xborrower';
const intent = (n: number) => `${TX_KEY}#run.${n}`;
export const TX_FOREIGN_INTENT = 'fill-7';

/** The fees each scenario hash bids. */
const feesOf = (hash: string) => ({
  maxFeePerGas: hash.endsWith('2') ? 9n : 5n,
  maxPriorityFeePerGas: 1n,
});

const sent = (
  n: number,
  hash: string,
  {
    nonce,
    status = 'accepted',
    kind = 'step',
  }: {
    nonce: number;
    status?: Extract<KernelActivity, { type: 'sent' }>['status'];
    kind?: Extract<KernelActivity, { type: 'sent' }>['kind'];
  },
): KernelActivity => ({
  type: 'sent',
  intentId: intent(n),
  step: 0,
  kind,
  nonce,
  hash,
  status,
  ...feesOf(hash),
});

const notice = (
  n: number,
  kind: Exclude<Notice, 'refused'>,
  {
    included,
    reason,
  }: { included?: { hash: string; block: number; success?: boolean }[]; reason?: string } = {},
): KernelActivity => ({
  type: 'notice',
  intentId: intent(n),
  notice: kind,
  ...(reason !== undefined && { reason }),
  ...(included && {
    included: included.map((inclusion) => ({ step: 0, success: true, ...inclusion })),
  }),
});

const cancelled = (n: number, reason: string): KernelActivity => ({
  type: 'notice',
  intentId: intent(n),
  notice: 'compensated',
  code: 'cancelled',
  reason,
  included: [],
});

const refused = (n: number, refusal: Refusal): KernelActivity => ({
  type: 'notice',
  intentId: intent(n),
  notice: 'refused',
  ...refusal,
});

/**
 * Kernel transitions that reach every `tx.*` event, `kernel.alarm`, and every branch of the reporter: each intent
 * `n` of {@link TX_KEY} ends in a different way, and one foreign intent id is not the library's.
 */
export const TX_SCENARIO: readonly (readonly KernelActivity[])[] = [
  [notice(0, 'admitted'), sent(0, '0xa1', { nonce: 5 })],
  [sent(0, '0xa1', { nonce: 5 })],
  [sent(0, '0xa2', { nonce: 5 }), notice(0, 'compensating')],
  [notice(0, 'settled', { included: [{ hash: '0xa2', block: 9 }] })],
  [
    sent(1, '0xb1', { nonce: 6, status: 'unknown' }),
    sent(1, '0xb2', { nonce: 6, status: 'accepted', kind: 'neutralizer' }),
  ],
  [notice(1, 'compensated', { included: [{ hash: '0xb2', block: 10 }] })],
  [sent(2, '0xc1', { nonce: 7 }), sent(2, '0xc3', { nonce: 11 })],
  [notice(2, 'abandoned', { included: [], reason: 'deadline passed' })],
  [
    sent(3, '0xd1', { nonce: 8, status: 'withheld' }),
    sent(3, '0xd2', { nonce: 8, status: 'rejected', kind: 'neutralizer' }),
  ],
  [
    refused(3, {
      code: 'evidence_predates_own_effect',
      reason: 'evidence 0xmarket:0xborrower predates our own effect on 0xmarket',
    }),
  ],
  [refused(4, { code: 'lifecycle', reason: 'stopped' })],
  [notice(7, 'abandoned', { included: [], reason: 'deadline passed' })],
  [notice(5, 'settled', { included: [{ hash: '0x99', block: 11 }] })],
  [
    sent(6, '0xe1', { nonce: 9 }),
    notice(6, 'failed', {
      included: [{ hash: '0xe1', block: 12, success: false }],
      reason: 'reverted',
    }),
  ],
  [sent(8, '0xg1', { nonce: 12 }), cancelled(8, 'evidence expired')],
  [
    {
      type: 'sent',
      intentId: TX_FOREIGN_INTENT,
      step: 0,
      kind: 'fill',
      nonce: 10,
      hash: '0xf1',
      status: 'accepted',
      ...feesOf('0xf1'),
    },
    { type: 'notice', intentId: TX_FOREIGN_INTENT, notice: 'settled', included: [] },
  ],
  [{ type: 'alarm', reason: 'malformed clock reading' }],
];

/** Every primitive a record carries, depth first, whatever its field names. */
export const leaves = (value: unknown): unknown[] =>
  value !== null && typeof value === 'object' ? Object.values(value).flatMap(leaves) : [value];

/** Every plain object in a record, the record itself included. */
export const objects = (value: unknown): object[] =>
  value !== null && typeof value === 'object'
    ? [...(Array.isArray(value) ? [] : [value]), ...Object.values(value).flatMap(objects)]
    : [];

/** Every list in a record. */
export const lists = (value: unknown): unknown[][] =>
  value !== null && typeof value === 'object'
    ? [...(Array.isArray(value) ? [value] : []), ...Object.values(value).flatMap(lists)]
    : [];

/** The primitives of every object in a record that names `subject` as one of its own values. */
export const about = (record: unknown, subject: unknown) =>
  objects(record)
    .filter((item) => Object.values(item).includes(subject))
    .map(leaves);

export const SECRET = 'canary-credential-0123';
export const LEAK_URL = `https://user:${SECRET}@rpc.example/v2/${SECRET}`;

/** `error` disguised so its constructor name, `name` and message each carry {@link LEAK_URL}. */
export const poisoned = <E extends Error>(error: E): E => {
  const label = `${LEAK_URL}${SECRET}`;
  const Base = error.constructor as new (...args: never[]) => Error;
  const Poisoned = { [label]: class extends Base {} }[label];
  Object.setPrototypeOf(error, Poisoned.prototype);
  error.name = label;
  error.message = `${LEAK_URL} ${error.message}`;
  return error;
};

/** `cause` poisoned, then wrapped in a poisoned viem error the way an action such as gas estimation wraps it. */
export const wrapped = (cause: Error) =>
  poisoned(new BaseError(SECRET, { cause: poisoned(cause) }));

/** A value that throws on any inspection, `instanceof` included. */
export const revoked = () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
};

const SOLIDITY_ERROR = [{ type: 'error', name: 'Error', inputs: [{ type: 'string' }] }] as const;

/** A node's poisoned revert whose `Error(string)` argument carries {@link SECRET} outside any URL. */
export const rpcReverted = () =>
  poisoned(
    new RpcRequestError({
      url: LEAK_URL,
      body: {},
      error: {
        code: 3,
        message: `execution reverted: denied ${SECRET}`,
        data: encodeErrorResult({
          abi: SOLIDITY_ERROR,
          errorName: 'Error',
          args: [`denied ${SECRET}`],
        }),
      },
    }),
  );
