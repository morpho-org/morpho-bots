import type { Hex } from 'viem';

import {
  createPublicClient,
  custom,
  InvalidInputRpcError,
  InvalidParamsRpcError,
  LimitExceededRpcError,
  numberToHex,
  ResourceNotFoundRpcError,
} from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LaggingNodeError } from '../src/errors';
import { createKernelChain, parseFinality } from '../src/kernel-chain';

const ACCOUNT = '0x00000000000000000000000000000000000000aa';
const TX_HASH: Hex = `0x${'77'.repeat(32)}`;
const hashOf = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const HEAD = 10;
const MINED_IN = 5;
const LATEST = 3;
const PENDING = 4;
const blockAt = (n: number) => ({
  number: n,
  hash: hashOf(n),
  parentHash: hashOf(n - 1),
  timestamp: BigInt(1_000 + n),
});
const AT = blockAt(HEAD);
const NOT_SEEN = { code: ResourceNotFoundRpcError.code };

type Chain = {
  /** The transactions each block reports holding. */
  blockTransactions?: (n: number) => { hash: Hex; from: string; nonce: Hex }[];
  receiptBlockHash?: Hex;
  pendingHead?: boolean;
  /** How the node answers the `safe` tag, when it does not serve it as a block. */
  safe?: 'rejects the tag' | 'has no block' | 'is down';
  head?: number;
  minedIn?: number;
  /** Every height the account's nonce is read at. */
  countedAt?: number[];
  /** How the node answers each nonce read pinned by hash, in turn: a count, or an RPC error code. */
  pinned?: (number | { code: number })[];
  /** The block parameter of every pinned nonce read. */
  pinnedTo?: unknown[];
  /** How the node answers each pending count, in turn: a count, an RPC error code, or never. */
  pending?: (number | { code: number } | 'never')[];
  /** Which of the two nonce reads the node answers last. */
  last?: 'pinned' | 'pending';
};

const chainOf = (fake: Chain = {}) => {
  const head = fake.head ?? HEAD;
  const minedIn = fake.minedIn ?? MINED_IN;
  const transactions =
    fake.blockTransactions ??
    ((n: number) => (n === minedIn ? [{ hash: TX_HASH, from: ACCOUNT, nonce: '0x0' }] : []));
  const block = (n: number, full: boolean) => ({
    number: fake.pendingHead && n === HEAD ? null : numberToHex(n),
    hash: fake.pendingHead && n === HEAD ? null : hashOf(n),
    parentHash: hashOf(n - 1),
    timestamp: numberToHex(1_000 + n),
    transactions: full ? transactions(n) : [],
  });
  const answer = async (read: 'pinned' | 'pending', value: number | { code: number }) => {
    if (fake.last === read) await new Promise((resolve) => setTimeout(resolve, 5));
    if (typeof value === 'number') return numberToHex(value);
    throw Object.assign(new Error(`${read} read failed`), value);
  };
  const countAt = (at: unknown) => {
    if (at === 'pending') {
      const pending = fake.pending?.shift() ?? PENDING;
      return pending === 'never' ? new Promise<never>(() => {}) : answer('pending', pending);
    }
    if (typeof at === 'object') {
      fake.pinnedTo?.push(at);
      return answer('pinned', fake.pinned?.shift() ?? LATEST);
    }
    const height = Number(BigInt(at as Hex));
    fake.countedAt?.push(height);
    return numberToHex(height >= minedIn ? 1 : 0);
  };
  const request = async ({ method, params }: { method: string; params?: unknown[] }) => {
    switch (method) {
      case 'eth_blockNumber':
        return numberToHex(head);
      case 'eth_getTransactionCount':
        return countAt(params?.[1]);
      case 'eth_getBlockByNumber': {
        const tag = params?.[0] as string;
        if (tag === 'safe' && fake.safe === 'rejects the tag')
          throw Object.assign(new Error('invalid block tag'), { code: -32602 });
        if (tag === 'safe' && fake.safe === 'has no block') return null;
        if (tag === 'safe' && fake.safe === 'is down') throw new Error('connection reset');
        return block(
          tag === 'latest' ? HEAD : tag === 'safe' ? HEAD - 2 : Number(BigInt(tag)),
          Boolean(params?.[1]),
        );
      }
      case 'eth_getTransactionReceipt':
        return {
          transactionHash: TX_HASH,
          blockHash: fake.receiptBlockHash ?? hashOf(minedIn),
          blockNumber: numberToHex(minedIn),
          status: '0x1',
          logs: [],
        };
      default:
        throw new Error(`unexpected ${method}`);
    }
  };
  return createKernelChain({
    client: createPublicClient({ transport: custom({ request }, { retryCount: 0 }) }),
    account: ACCOUNT,
    finality: 'safe',
    commitment: () => Promise.reject(new Error('none')),
  });
};

/** Each nonce read's latest count, `lagging` for a lagging node, or any other failure as thrown. */
const outcomes = async (chain: ReturnType<typeof chainOf>, heights: number[]) => {
  const seen: unknown[] = [];
  for (const n of heights)
    seen.push(
      await chain.nonceAt(blockAt(n)).then(
        (nonce) => nonce.latest,
        (error: unknown) => (error instanceof LaggingNodeError ? 'lagging' : error),
      ),
    );
  return seen;
};

describe('createKernelChain', () => {
  afterEach(() => vi.useRealTimers());

  it('reads the head and the block the finality tag names', async () => {
    expect(await chainOf().latest()).toStrictEqual({
      head: { number: HEAD, hash: hashOf(HEAD), parentHash: hashOf(HEAD - 1), timestamp: 1_010n },
      finalized: { number: HEAD - 2, timestamp: 1_008n },
    });
  });

  it('reads the safe block, or none from a node that does not serve the tag', async () => {
    expect((await chainOf().safe())?.number).toBe(HEAD - 2);
    expect(await chainOf({ safe: 'rejects the tag' }).safe()).toBeNull();
    expect(await chainOf({ safe: 'has no block' }).safe()).toBeNull();
    await expect(chainOf({ safe: 'is down' }).safe()).rejects.toThrow();
  });

  it('reads no finalized block from a node that does not serve the finality tag, and fails on one that is down', async () => {
    expect((await chainOf({ safe: 'rejects the tag' }).latest()).finalized).toBeNull();
    expect((await chainOf({ safe: 'has no block' }).latest()).finalized).toBeNull();
    await expect(chainOf({ safe: 'is down' }).latest()).rejects.toThrow();
  });

  it('refuses a pending block rather than reading it as the head', async () => {
    await expect(chainOf({ pendingHead: true }).latest()).rejects.toThrow(
      'chain returned a pending block',
    );
  });

  it('refuses a finality rule other than safe, finalized, or a non-negative integer depth', () => {
    for (const finality of ['latest', undefined, null, { depth: -1 }, { depth: 1.5 }])
      expect(() =>
        createKernelChain({
          client: createPublicClient({ transport: custom({ request: async () => null }) }),
          account: ACCOUNT,
          finality: finality as never,
          commitment: () => Promise.reject(new Error('none')),
        }),
      ).toThrow('finality must be safe, finalized, or a non-negative integer depth');
  });

  it('reads the nonce at the block it is pinned to by hash, canonical only, and the pending count', async () => {
    const pinnedTo: unknown[] = [];
    expect(await chainOf({ pinnedTo }).nonceAt(AT)).toStrictEqual({
      latest: LATEST,
      pending: PENDING,
    });
    expect(pinnedTo).toStrictEqual([{ blockHash: AT.hash, requireCanonical: true }]);
  });

  it.each([
    ['has not seen', NOT_SEEN],
    ['does not hold canonical', { code: InvalidInputRpcError.code }],
  ])('reads a nonce pinned to a block the node %s as a lagging node', async (_, miss) => {
    const chain = chainOf({ pinned: [LATEST, miss] });
    expect(await outcomes(chain, [HEAD, HEAD])).toStrictEqual([LATEST, 'lagging']);
  });

  it.each([
    ['as the head moves on', [HEAD + 1, HEAD + 2, HEAD + 3]],
    ['at a head that stalled', [HEAD, HEAD, HEAD]],
  ] as const)(
    'reports misses that go on 30 seconds after a read first found the newest block as the failure they are, %s',
    async (_, heights) => {
      vi.useFakeTimers({ toFake: ['performance'] });
      const chain = chainOf({ pinned: [LATEST, NOT_SEEN, NOT_SEEN, NOT_SEEN] });
      const seen = await outcomes(chain, [HEAD]);
      for (const [n, elapsedMs] of [
        [heights[0], 10_000],
        [heights[1], 20_000],
        [heights[2], 1],
      ] as const) {
        vi.advanceTimersByTime(elapsedMs);
        seen.push(...(await outcomes(chain, [n])));
      }
      expect(seen).toStrictEqual([
        LATEST,
        'lagging',
        'lagging',
        expect.any(ResourceNotFoundRpcError),
      ]);
    },
  );

  it('reopens the lag window when a read finds a newer block', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const chain = chainOf({ pinned: [LATEST, NOT_SEEN, LATEST, NOT_SEEN] });
    const seen = await outcomes(chain, [HEAD]);
    vi.advanceTimersByTime(30_001);
    seen.push(...(await outcomes(chain, [HEAD + 1, HEAD + 1])));
    vi.advanceTimersByTime(10_000);
    seen.push(...(await outcomes(chain, [HEAD + 2])));
    expect(seen).toStrictEqual([LATEST, expect.any(ResourceNotFoundRpcError), LATEST, 'lagging']);
  });

  it('lets no read of a block already found extend how long misses there count as lag', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const chain = chainOf({ pinned: [LATEST, LATEST, NOT_SEEN, LATEST, NOT_SEEN] });
    const seen = await outcomes(chain, [HEAD]);
    vi.advanceTimersByTime(10_000);
    seen.push(...(await outcomes(chain, [HEAD, HEAD])));
    vi.advanceTimersByTime(20_001);
    seen.push(...(await outcomes(chain, [HEAD, HEAD])));
    expect(seen).toStrictEqual([
      LATEST,
      LATEST,
      'lagging',
      LATEST,
      expect.any(ResourceNotFoundRpcError),
    ]);
  });

  it('lets no read of an older block extend how long misses count as lag', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const chain = chainOf({ pinned: [LATEST, LATEST, NOT_SEEN] });
    const seen = await outcomes(chain, [HEAD]);
    vi.advanceTimersByTime(20_000);
    seen.push(...(await outcomes(chain, [HEAD - 2])));
    vi.advanceTimersByTime(10_001);
    seen.push(...(await outcomes(chain, [HEAD])));
    expect(seen).toStrictEqual([LATEST, LATEST, expect.any(ResourceNotFoundRpcError)]);
  });

  it('reports a miss before any read has found its block, or below the newest one found, as the failure it is', async () => {
    const chain = chainOf({ pinned: [NOT_SEEN, LATEST, LATEST, NOT_SEEN] });
    expect(await outcomes(chain, [HEAD, HEAD, HEAD - 2, HEAD - 1])).toStrictEqual([
      expect.any(ResourceNotFoundRpcError),
      LATEST,
      LATEST,
      expect.any(ResourceNotFoundRpcError),
    ]);
  });

  it('reports any other failure of a pinned nonce read as it is', async () => {
    const chain = chainOf({ pinned: [LATEST, { code: InvalidParamsRpcError.code }] });
    expect(await outcomes(chain, [HEAD, HEAD])).toStrictEqual([
      LATEST,
      expect.any(InvalidParamsRpcError),
    ]);
  });

  it.each(['pinned', 'pending'] as const)(
    'reports a failed pending read over a lagging node, when the %s read answers last',
    async (last) => {
      const chain = chainOf({
        pinned: [LATEST, NOT_SEEN],
        pending: [PENDING, { code: LimitExceededRpcError.code }],
        last,
      });
      expect(await outcomes(chain, [HEAD, HEAD])).toStrictEqual([
        LATEST,
        expect.any(LimitExceededRpcError),
      ]);
    },
  );

  it('fails on a pinned failure that is no lag without waiting on the pending read', async () => {
    const chain = chainOf({ pinned: [{ code: InvalidParamsRpcError.code }], pending: ['never'] });
    await expect(chain.nonceAt(AT)).rejects.toBeInstanceOf(InvalidParamsRpcError);
  });

  it('finds the transaction that consumed a nonce, in the block that first counts it', async () => {
    expect(await chainOf().nonceTx(0)).toStrictEqual({
      hash: TX_HASH,
      block: MINED_IN,
      blockHash: hashOf(MINED_IN),
      status: 'success',
      logs: [],
    });
    expect(await chainOf().nonceTx(1)).toBeNull();
  });

  it('searches back from the head, so a recent nonce costs a few reads on a long chain', async () => {
    const countedAt: number[] = [];
    const head = 40_000_000;
    const found = await chainOf({ head, minedIn: head - 2, countedAt }).nonceTx(0);
    expect(found?.block).toBe(head - 2);
    expect(countedAt).toStrictEqual([head, head - 1, head - 3, head - 2]);
  });

  it('throws when the receipt names another block than the one searched', async () => {
    await expect(chainOf({ receiptBlockHash: hashOf(99) }).nonceTx(0)).rejects.toThrow(
      'nonce lookup crossed a reorg',
    );
  });

  it('throws when the block that consumed the nonce holds no transaction from the account', async () => {
    const stranger = { hash: TX_HASH, from: `0x${'bb'.repeat(20)}`, nonce: '0x0' as Hex };
    await expect(
      chainOf({ blockTransactions: (n) => (n === MINED_IN ? [stranger] : []) }).nonceTx(0),
    ).rejects.toThrow('nonce lookup found no transaction');
  });
});

describe('parseFinality', () => {
  it('reads a tag or a positive depth and refuses anything else', () => {
    expect(parseFinality('safe')).toBe('safe');
    expect(parseFinality('finalized')).toBe('finalized');
    expect(parseFinality('12')).toStrictEqual({ depth: 12 });
    for (const bad of ['', 'latest', '0', '-1', '1.5', 'Safe', '1234567']) {
      expect(parseFinality(bad)).toBeUndefined();
    }
  });
});
