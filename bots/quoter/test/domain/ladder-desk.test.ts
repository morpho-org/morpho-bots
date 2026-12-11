import type { Hex } from 'viem';

import { concat, keccak256 } from 'viem';
import { describe, expect, test } from 'vitest';

import type { ValidLadderConfig } from '../../src/domain/ladder';
import type { LadderDesk } from '../../src/domain/ladder-desk';

import { marketKey } from '../../src/application/engine/readings';
import { ladderDeskKey, ladderDesks } from '../../src/domain/ladder-desk';

const first: Hex = `0x${'aa'.repeat(32)}`;
const second: Hex = `0x${'0b'.repeat(32)}`;
const third: Hex = `0x${'cc'.repeat(32)}`;
const config = (marketId: Hex, sharedLendBudget?: true) =>
  ({ marketId, ...(sharedLendBudget ? { sharedLendBudget } : {}) }) as ValidLadderConfig;

describe('ladderDeskKey', () => {
  test('keys one market exactly as its ladder controller key', () => {
    const mixedCase: Hex = `0x${'AB'.repeat(32)}`;
    expect(ladderDeskKey([mixedCase])).toBe(marketKey('ladder', mixedCase));
  });

  test('keys several markets by the hash of their sorted lower-case ids, whatever their order', () => {
    const key = `ladder:${keccak256(concat([second, first]))}`;
    expect(ladderDeskKey([first, second])).toBe(key);
    expect(ladderDeskKey([second, first.toUpperCase().replace('0X', '0x') as Hex])).toBe(key);
  });

  test('refuses no market or a repeated one', () => {
    expect(() => ladderDeskKey([])).toThrow('must be distinct and nonempty');
    expect(() => ladderDeskKey([first, first])).toThrow('must be distinct and nonempty');
  });
});

describe('ladderDesks', () => {
  test('gives each ordinary market its own desk and every member one shared desk', () => {
    const expected: LadderDesk[] = [
      { key: marketKey('ladder', first), marketIds: [first], shared: false },
      { key: ladderDeskKey([second, third]), marketIds: [second, third], shared: true },
    ];
    expect(ladderDesks([config(first), config(second, true), config(third, true)])).toEqual(
      expected,
    );
  });

  test('leaves ordinary ladders keyed as before', () => {
    expect(ladderDesks([config(first), config(second)]).map((desk) => desk.key)).toEqual([
      marketKey('ladder', first),
      marketKey('ladder', second),
    ]);
  });

  test('refuses a lone member', () => {
    expect(() => ladderDesks([config(first), config(second, true)])).toThrow(
      'needs at least two members',
    );
  });
});
