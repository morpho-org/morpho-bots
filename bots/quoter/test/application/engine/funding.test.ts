import { maxUint256 } from 'viem';
import { describe, expect, test } from 'vitest';

import type { FundingPolicy } from '../../../src/application/engine/funding';
import type { SignerCash } from '../../../src/application/engine/world';

import { decideFunding } from '../../../src/application/engine/funding';

const MINIMUM = 100_000_000n;
/** A Blue Market holding 5M of a 6-decimal token, its shares at their initial price. */
const market = {
  totalSupplyAssets: 5_000_000_000_000n,
  totalSupplyShares: 5_000_000_000_000_000_000n,
};
const supply = (signerIsMaker = false): FundingPolicy => ({
  mode: 'supply',
  minimumSupplyAssets: MINIMUM,
  signerIsMaker,
});
const cash = (
  cashBalance: bigint,
  blue?: Partial<NonNullable<SignerCash['blue']>>,
): SignerCash => ({
  cashBalance,
  blue: { allowance: maxUint256, ...market, ...blue },
});
const decided = (value: SignerCash, policy: FundingPolicy = supply(), startupPending = false) =>
  decideFunding({ cash: { ok: true, value }, startupPending }, policy);

describe('decideFunding in supply mode', () => {
  test('supplies the whole balance once it reaches the minimum', () => {
    expect(decided(cash(MINIMUM))).toMatchObject({
      desire: `supply:${MINIMUM}`,
      act: { operation: 'supply', assets: MINIMUM, identity: `supply:${MINIMUM}` },
    });
  });

  test('holds a balance below the minimum', () => {
    expect(decided(cash(MINIMUM - 1n))).toStrictEqual({
      report: expect.objectContaining({ hold: 'below-minimum' }),
    });
  });

  test('approves Blue for the maximum, alone, while its allowance is zero', () => {
    const { act, desire } = decided(cash(MINIMUM, { allowance: 0n }));
    expect(act).toStrictEqual({
      operation: 'approve',
      assets: maxUint256,
      identity: `approve:${maxUint256}`,
    });
    expect(desire).toBe(act?.identity);
  });

  test('holds an allowance above zero but below the balance, approving nothing over it', () => {
    expect(decided(cash(MINIMUM, { allowance: MINIMUM - 1n }))).toStrictEqual({
      report: expect.objectContaining({ hold: 'partial-allowance' }),
    });
    expect(decided(cash(MINIMUM, { allowance: MINIMUM })).act?.operation).toBe('supply');
  });

  test('holds a supply that mints no share', () => {
    const { act, report } = decided(
      cash(MINIMUM, { totalSupplyAssets: 10n ** 30n, totalSupplyShares: 0n }),
    );
    expect(act).toBeUndefined();
    expect(report.hold).toBe('zero-shares');
  });

  test('holds a supply that loses a basis point or more to rounding', () => {
    const { act, report } = decided(
      cash(600_000_000_000n, { totalSupplyAssets: 10n ** 18n, totalSupplyShares: 1_000_000n }),
    );
    expect(act).toBeUndefined();
    expect(report.hold).toBe('rounding-loss');
  });

  test('holds a maker that signs until what an earlier run left is retired', () => {
    expect(decided(cash(MINIMUM), supply(true), true).report.hold).toBe('startup-pending');
    expect(decided(cash(MINIMUM), supply(true), false).act?.operation).toBe('supply');
  });

  test('supplies from a separate signer whatever an earlier run left', () => {
    expect(decided(cash(MINIMUM), supply(false), true).act?.operation).toBe('supply');
  });

  test('decides nothing from a failed read or one without the market', () => {
    expect(
      decideFunding(
        { cash: { ok: false, errorName: 'TypeError' }, startupPending: false },
        supply(),
      ),
    ).toStrictEqual({ report: expect.objectContaining({ status: 'unavailable' }) });
    expect(decided({ cashBalance: MINIMUM })).toStrictEqual({
      report: expect.objectContaining({ status: 'unavailable' }),
    });
  });
});

describe('decideFunding in return mode', () => {
  const RETURN_MINIMUM = 10n;
  const returning: FundingPolicy = { mode: 'return', minimumReturnAssets: RETURN_MINIMUM };

  test('returns the whole balance to the maker once it reaches the minimum', () => {
    expect(decided({ cashBalance: RETURN_MINIMUM }, returning)).toMatchObject({
      desire: `return:${RETURN_MINIMUM}`,
      act: { operation: 'return', assets: RETURN_MINIMUM, identity: `return:${RETURN_MINIMUM}` },
    });
  });

  test('holds a balance below the minimum', () => {
    expect(decided({ cashBalance: RETURN_MINIMUM - 1n }, returning)).toStrictEqual({
      report: expect.objectContaining({ hold: 'below-minimum' }),
    });
  });
});
