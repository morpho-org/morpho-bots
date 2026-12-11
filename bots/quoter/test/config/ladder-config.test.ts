import type { Address, Hex } from 'viem';

import { base, rpcEndpoint } from '@repo/kit';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { stringify } from 'yaml';

import type { ConfigurationLoadOptions } from '../../src/config/config-source.utils';

import { ConfigService } from '../../src/config/config.service';
import { ladderCollateralMarketIds, ladderConfigsValue } from '../../src/config/market-collections';
import { ConfigValidationError } from '../../src/errors';

const marketId: Hex = `0x${'55'.repeat(32)}`;
const secondMarketId: Hex = `0x${'66'.repeat(32)}`;
const baseEnvironment = {
  CHAIN_ID: '8453',
  RPC_URL: 'https://rpc.example',
  REFERENCE_RPC_URL: 'https://archive.example',
  MAKER_PRIVATE_KEY: `0x${'11'.repeat(32)}`,
  MAKER_ADDRESS: '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A',
  MIDNIGHT_ADDRESS: '0x2222222222222222222222222222222222222222',
  LOAN_ASSET_ADDRESS: '0x3333333333333333333333333333333333333333',
  RATIFIER_ADDRESS: '0x4444444444444444444444444444444444444444',
  MARKET_IDS: marketId,
  REFERENCE_MARKET_ID: `0x${'77'.repeat(32)}`,
  NATIVE_RESERVE_WEI: '10',
  MAX_FEE_GWEI: '100',
  MAX_TRANSACTION_SPEND_WEI: '100000000000000000',
  MAX_CONTINUOUS_FEE_CAP: '0',
  KERNEL_ENROLLMENT: 'enrolling',
  MAX_PUBLICATION_GAS: '5000000',
  MAX_PUBLICATION_DATA_BYTES: '65536',
  MAX_CANCELLATION_GAS: '100000',
  MAX_BATCH_CANCELLATION_GAS: '1000000',
  MAX_BATCH_CANCELLATION_DATA_BYTES: '65536',
  MAX_RATIFICATION_GAS: '100000',
  MORPHO_API_BASE_URL: 'https://api.example',
  ROUTER_API_BASE_URL: 'https://router.example',
};
const item = (overrides: Record<string, unknown> = {}) => ({
  marketId,
  quotePremiumBps: '0',
  spreadBps: '200',
  stepBps: '100',
  rungCount: '3',
  sizeSkewBps: '0',
  lowerRateBudgetAssets: '10',
  higherRateBudgetAssets: '10',
  targetMarketExposureAssets: '20',
  maximumTotalExposureAssets: '20',
  minimumOfferAssets: '1',
  groupMode: 'shared-rung',
  loopIntervalSeconds: '3600',
  movementToleranceBps: '10',
  minimumRateBps: '200',
  maximumRateBps: '800',
  ...overrides,
});
const bootstrapItem = (overrides: Record<string, unknown> = {}) => ({
  marketId,
  creditTarget: '10',
  acceptanceAssets: '1',
  offerSize: '2',
  premiumBps: '0',
  maximumMarketExposure: '20',
  maximumTotalExposure: '20',
  minimumRateBps: '200',
  maximumRateBps: '800',
  autoRefill: false,
  ...overrides,
});
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true })));
});

describe('ladder configuration loading', () => {
  test('loads variable-rate and hardcoded target strategies independently', () => {
    const config = ConfigService.from({
      ...baseEnvironment,
      BOOTSTRAP_MARKETS: JSON.stringify([
        bootstrapItem({
          targetRate: { strategy: 'hardcoded', hardcodedRateBps: '400' },
          minimumRateBps: '300',
        }),
      ]),
      LADDER_MARKETS: JSON.stringify([item({ targetRate: { strategy: 'variable_rate_avg' } })]),
    });

    expect(config.bootstrap[0]?.targetRate).toEqual({
      strategy: 'hardcoded',
      hardcodedRateBps: 400n,
    });
    expect(config.ladder[0]?.targetRate).toEqual({ strategy: 'variable_rate_avg' });
  });

  test('defaults each omitted target strategy to variable-rate average', () => {
    const config = ConfigService.from({
      ...baseEnvironment,
      LADDER_MARKETS: JSON.stringify([item({ targetRate: undefined })]),
    });

    expect(config.ladder[0]?.targetRate).toEqual({ strategy: 'variable_rate_avg' });
  });

  test('rejects a hardcoded bootstrap target whose premium-adjusted rate exceeds its bounds', () => {
    expect(() =>
      ConfigService.from({
        ...baseEnvironment,
        BOOTSTRAP_MARKETS: JSON.stringify([
          bootstrapItem({
            targetRate: { strategy: 'hardcoded', hardcodedRateBps: '801' },
          }),
        ]),
      }),
    ).toThrow('must be at most maximumRateBps');
  });

  test('rejects a hardcoded ladder target whose outer rung exceeds its bounds', () => {
    expect(() =>
      ConfigService.from({
        ...baseEnvironment,
        LADDER_MARKETS: JSON.stringify([
          item({
            targetRate: { strategy: 'hardcoded', hardcodedRateBps: '700' },
          }),
        ]),
      }),
    ).toThrow('higher rung is outside the configured hard range');
  });

  test('loads a nested YAML ladder maturity premium with quoted and bare integers', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ladder-config-'));
    directories.push(directory);
    const path = join(directory, 'quoter-bot.yaml');
    const yamlItem = Object.entries(item())
      .map(([key, value]) => `    ${key}: '${value}'`)
      .join('\n');
    await writeFile(
      path,
      `ladder:\n  -\n${yamlItem}\n    maturityPremium:\n      shape: linear\n      premiumPerYearBps: '120'\n      maximumPremiumBps: 300\n`,
    );

    const config = await ConfigService.load(baseEnvironment, { configPath: path });

    expect(config.ladder[0]?.maturityPremium).toEqual({
      shape: 'linear',
      premiumPerYearBps: 120n,
      maximumPremiumBps: 300n,
    });
  });

  test('loads a LADDER_MARKETS maturity premium and omits the absent optional cap', () => {
    const config = ConfigService.from({
      ...baseEnvironment,
      LADDER_MARKETS: JSON.stringify([
        item({ maturityPremium: { shape: 'linear', premiumPerYearBps: '120' } }),
      ]),
    });

    expect(config.ladder[0]?.maturityPremium).toEqual({
      shape: 'linear',
      premiumPerYearBps: 120n,
    });
    expect(config.ladder[0]?.quotePremiumBps).toBe(0n);
  });

  test.each([
    [
      'unsupported nested key',
      { shape: 'linear', premiumPerYearBps: '120', slopeBps: '1' },
      'ladder[0].maturityPremium contains an unsupported key',
    ],
    [
      'unsupported shape',
      { shape: 'quadratic', premiumPerYearBps: '120' },
      'ladder[0].maturityPremium.shape must be linear',
    ],
    [
      'missing slope',
      { shape: 'linear' },
      'ladder[0].maturityPremium.premiumPerYearBps is required',
    ],
    [
      'non-positive slope',
      { shape: 'linear', premiumPerYearBps: '0' },
      'ladder[0].maturityPremium.premiumPerYearBps must be positive',
    ],
    [
      'number token slope',
      { shape: 'linear', premiumPerYearBps: 120 },
      'ladder[0].maturityPremium.premiumPerYearBps must be an integer',
    ],
    [
      'non-positive cap',
      { shape: 'linear', premiumPerYearBps: '120', maximumPremiumBps: '0' },
      'ladder[0].maturityPremium.maximumPremiumBps must be positive',
    ],
  ])(
    'rejects an invalid LADDER_MARKETS maturity premium: %s',
    (_name, maturityPremium, message) => {
      expect(() =>
        ConfigService.from({
          ...baseEnvironment,
          LADDER_MARKETS: JSON.stringify([item({ maturityPremium })]),
        }),
      ).toThrow(message);
    },
  );

  test.each([
    ['an uncapped maturity premium reaching the minimum at long maturities', undefined],
    ['a capped maturity premium whose highest reachable center fits the shape', '300'],
  ])('accepts a hardcoded ladder shape breaching the minimum with %s', (_name, cap) => {
    const config = ConfigService.from({
      ...baseEnvironment,
      LADDER_MARKETS: JSON.stringify([
        item({
          targetRate: { strategy: 'hardcoded', hardcodedRateBps: '400' },
          maturityPremium: {
            shape: 'linear',
            premiumPerYearBps: '200',
            ...(cap === undefined ? {} : { maximumPremiumBps: cap }),
          },
        }),
      ]),
    });

    expect(config.ladder[0]?.targetRate).toEqual({ strategy: 'hardcoded', hardcodedRateBps: 400n });
  });

  test.each([
    [
      'a capped premium that can never lift the lower rung inside',
      {
        hardcodedRateBps: '400',
        maturityPremium: { shape: 'linear', premiumPerYearBps: '200', maximumPremiumBps: '50' },
        message: 'lower rung is outside the configured hard range',
      },
    ],
    [
      'a base higher rung already above the maximum at every maturity',
      {
        hardcodedRateBps: '700',
        maturityPremium: { shape: 'linear', premiumPerYearBps: '200' },
        message: 'higher rung is outside the configured hard range',
      },
    ],
    [
      'an uncapped slope too shallow to lift the lower rung within the protocol horizon',
      {
        hardcodedRateBps: '300',
        maturityPremium: { shape: 'linear', premiumPerYearBps: '1' },
        message: 'lower rung is outside the configured hard range',
      },
    ],
  ])(
    'rejects a hardcoded ladder shape pinned outside the bounds at every maturity: %s',
    (_name, { hardcodedRateBps, maturityPremium, message }) => {
      expect(() =>
        ConfigService.from({
          ...baseEnvironment,
          LADDER_MARKETS: JSON.stringify([
            item({
              targetRate: { strategy: 'hardcoded', hardcodedRateBps },
              maturityPremium,
            }),
          ]),
        }),
      ).toThrow(message);
    },
  );

  test.each([
    [
      'BOOTSTRAP_MARKETS',
      {
        makeItem: bootstrapItem,
        targetRate: { strategy: 'hardcoded' },
        expectedField: 'bootstrap[0].targetRate.hardcodedRateBps',
        reason: 'missing',
        message: 'bootstrap[0].targetRate.hardcodedRateBps is required',
      },
    ],
    [
      'LADDER_MARKETS',
      {
        makeItem: item,
        targetRate: { strategy: 'hardcoded', hardcodedRateBps: '1e2' },
        expectedField: 'ladder[0].targetRate.hardcodedRateBps',
        reason: 'invalid-integer',
        message: 'ladder[0].targetRate.hardcodedRateBps must be an integer',
      },
    ],
    [
      'BOOTSTRAP_MARKETS',
      {
        makeItem: bootstrapItem,
        targetRate: { strategy: 'hardcoded', hardcodedRateBps: 400 },
        expectedField: 'bootstrap[0].targetRate.hardcodedRateBps',
        reason: 'invalid-integer',
        message: 'bootstrap[0].targetRate.hardcodedRateBps must be an integer',
      },
    ],
    [
      'LADDER_MARKETS',
      {
        makeItem: item,
        targetRate: { strategy: 'hardcoded', hardcodedRateBps: '0' },
        expectedField: 'ladder[0].targetRate.hardcodedRateBps',
        reason: 'out-of-range',
        message: 'ladder[0].targetRate.hardcodedRateBps must be positive',
      },
    ],
    [
      'BOOTSTRAP_MARKETS',
      {
        makeItem: bootstrapItem,
        targetRate: { strategy: 'hardcoded', hardcodedRateBps: '-1' },
        expectedField: 'bootstrap[0].targetRate.hardcodedRateBps',
        reason: 'invalid-integer',
        message: 'bootstrap[0].targetRate.hardcodedRateBps must be an integer',
      },
    ],
    [
      'BOOTSTRAP_MARKETS',
      {
        makeItem: bootstrapItem,
        targetRate: { strategy: 'unsupported' },
        expectedField: 'bootstrap[0].targetRate.strategy',
        reason: 'invalid-strategy',
        message: 'bootstrap[0].targetRate.strategy must be variable_rate_avg or hardcoded',
      },
    ],
    [
      'LADDER_MARKETS',
      {
        makeItem: item,
        targetRate: { strategy: 'variable_rate_avg', hardcodedRateBps: '400' },
        expectedField: 'ladder[0].targetRate',
        reason: 'unknown-key',
        message: 'ladder[0].targetRate contains an unsupported key',
      },
    ],
    [
      'BOOTSTRAP_MARKETS',
      {
        makeItem: bootstrapItem,
        targetRate: { strategy: 'hardcoded', hardcodedRateBps: '400', unsupported: true },
        expectedField: 'bootstrap[0].targetRate',
        reason: 'unknown-key',
        message: 'bootstrap[0].targetRate contains an unsupported key',
      },
    ],
  ])(
    'rejects invalid %s target-rate configuration %#',
    (field, { makeItem, targetRate, expectedField, reason, message }) => {
      let error: unknown;
      try {
        ConfigService.from({
          ...baseEnvironment,
          [field]: JSON.stringify([makeItem({ targetRate })]),
        });
      } catch (value) {
        error = value;
      }

      expect(error).toBeInstanceOf(ConfigValidationError);
      expect(error).toMatchObject({ field: expectedField, reason });
      expect((error as ConfigValidationError).message).toBe(message);
    },
  );

  describe('inventorySkew', () => {
    test('loads a nested YAML inventory skew with quoted and bare integers', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'ladder-config-'));
      directories.push(directory);
      const path = join(directory, 'quoter-bot.yaml');
      const yamlItem = Object.entries(item())
        .map(([key, value]) => `    ${key}: '${value}'`)
        .join('\n');
      await writeFile(
        path,
        `ladder:\n  -\n${yamlItem}\n    inventorySkew:\n      unitsPerStep: '5'\n      neutralCredit: 2\n      maxSkewBps: '300'\n`,
      );

      const config = await ConfigService.load(baseEnvironment, { configPath: path });

      expect(config.ladder[0]?.inventorySkew).toEqual({
        unitsPerStep: 5n,
        neutralCredit: 2n,
        maxSkewBps: 300n,
      });
    });

    test('loads a LADDER_MARKETS inventory skew and omits the absent optional fields', () => {
      const config = ConfigService.from({
        ...baseEnvironment,
        LADDER_MARKETS: JSON.stringify([item({ inventorySkew: { unitsPerStep: '5' } })]),
      });

      expect(config.ladder[0]?.inventorySkew).toStrictEqual({ unitsPerStep: 5n });
    });

    test('leaves inventorySkew absent when the block is omitted', () => {
      const config = ConfigService.from({
        ...baseEnvironment,
        LADDER_MARKETS: JSON.stringify([item()]),
      });

      expect(config.ladder[0]).not.toHaveProperty('inventorySkew');
    });

    test.each([
      [
        'unsupported nested key',
        { unitsPerStep: '5', skewBps: '1' },
        'ladder[0].inventorySkew contains an unsupported key',
      ],
      [
        'missing unitsPerStep',
        { neutralCredit: '1' },
        'ladder[0].inventorySkew.unitsPerStep is required',
      ],
      [
        'zero unitsPerStep',
        { unitsPerStep: '0' },
        'ladder[0].inventorySkew.unitsPerStep must be positive',
      ],
      [
        'number token unitsPerStep',
        { unitsPerStep: 5 },
        'ladder[0].inventorySkew.unitsPerStep must be an integer',
      ],
      [
        'negative neutralCredit',
        { unitsPerStep: '5', neutralCredit: '-1' },
        'ladder[0].inventorySkew.neutralCredit must be an integer',
      ],
      [
        'zero maxSkewBps',
        { unitsPerStep: '5', maxSkewBps: '0' },
        'ladder[0].inventorySkew.maxSkewBps must be positive',
      ],
      [
        'maxSkewBps beyond the hard range',
        { unitsPerStep: '5', maxSkewBps: '601' },
        'ladder[0].inventorySkew.maxSkewBps must not exceed maximumRateBps minus minimumRateBps',
      ],
      ['non-object block', '5', 'ladder[0].inventorySkew must be an object'],
    ])('rejects an invalid LADDER_MARKETS inventory skew: %s', (_name, inventorySkew, message) => {
      expect(() =>
        ConfigService.from({
          ...baseEnvironment,
          LADDER_MARKETS: JSON.stringify([item({ inventorySkew })]),
        }),
      ).toThrow(message);
    });
  });

  describe('debt', () => {
    test('loads a LADDER_MARKETS debt block and feeds its cap to setup qualification', () => {
      const config = ConfigService.from({
        ...baseEnvironment,
        LADDER_MARKETS: JSON.stringify([
          item({ debt: { maximumDebtUnits: '5000', stopBorrowingBeforeMaturitySeconds: '86400' } }),
        ]),
      });
      const debt = { maximumDebtUnits: 5000n, stopBorrowingBeforeMaturitySeconds: 86_400 };

      expect(config.ladder[0]?.debt).toStrictEqual(debt);
      expect(config.setup.debt).toEqual(new Map([[marketId, debt]]));
    });

    test('accepts zero stopBorrowingBeforeMaturitySeconds as borrowing until maturity', () => {
      const config = ConfigService.from({
        ...baseEnvironment,
        LADDER_MARKETS: JSON.stringify([
          item({ debt: { maximumDebtUnits: '5000', stopBorrowingBeforeMaturitySeconds: '0' } }),
        ]),
      });

      expect(config.ladder[0]?.debt?.stopBorrowingBeforeMaturitySeconds).toBe(0);
    });

    test('leaves debt absent when the block is omitted', () => {
      const config = ConfigService.from({
        ...baseEnvironment,
        LADDER_MARKETS: JSON.stringify([item()]),
      });

      expect(config.ladder[0]).not.toHaveProperty('debt');
      expect(config.setup.debt).toEqual(new Map());
    });

    test.each([
      [
        'unsupported nested key',
        { maximumDebtUnits: '5', stopBorrowingBeforeMaturitySeconds: '0', bufferBps: '1' },
        'ladder[0].debt contains an unsupported key',
      ],
      ['missing maximumDebtUnits', {}, 'ladder[0].debt.maximumDebtUnits is required'],
      [
        'missing stopBorrowingBeforeMaturitySeconds',
        { maximumDebtUnits: '5' },
        'ladder[0].debt.stopBorrowingBeforeMaturitySeconds is required',
      ],
      [
        'negative stopBorrowingBeforeMaturitySeconds',
        { maximumDebtUnits: '5', stopBorrowingBeforeMaturitySeconds: '-1' },
        'ladder[0].debt.stopBorrowingBeforeMaturitySeconds must be an integer',
      ],
      [
        'fractional stopBorrowingBeforeMaturitySeconds',
        { maximumDebtUnits: '5', stopBorrowingBeforeMaturitySeconds: '1.5' },
        'ladder[0].debt.stopBorrowingBeforeMaturitySeconds must be an integer',
      ],
      [
        'unsafe stopBorrowingBeforeMaturitySeconds',
        { maximumDebtUnits: '5', stopBorrowingBeforeMaturitySeconds: '9007199254740993' },
        'ladder[0].debt.stopBorrowingBeforeMaturitySeconds must be a non-negative safe integer',
      ],
      [
        'zero maximumDebtUnits',
        { maximumDebtUnits: '0', stopBorrowingBeforeMaturitySeconds: '0' },
        'ladder[0].debt.maximumDebtUnits must be positive',
      ],
      [
        'number token maximumDebtUnits',
        { maximumDebtUnits: 5, stopBorrowingBeforeMaturitySeconds: '0' },
        'ladder[0].debt.maximumDebtUnits must be an integer',
      ],
      ['non-object block', '5', 'ladder[0].debt must be an object'],
    ])('rejects an invalid LADDER_MARKETS debt block: %s', (_name, debt, message) => {
      expect(() =>
        ConfigService.from({
          ...baseEnvironment,
          LADDER_MARKETS: JSON.stringify([item({ debt })]),
        }),
      ).toThrow(message);
    });

    test('rejects debt on a lend-only ladder, which never sells', () => {
      expect(() =>
        ConfigService.from({
          ...baseEnvironment,
          LADDER_MARKETS: JSON.stringify([
            item({
              lowerRateBudgetAssets: '0',
              debt: { maximumDebtUnits: '5', stopBorrowingBeforeMaturitySeconds: '0' },
            }),
          ]),
        }),
      ).toThrow('ladder[0].debt requires a nonzero lowerRateBudgetAssets');
    });
  });

  describe('sellOnlyFrom', () => {
    test('loads a UTC timestamp as block-time seconds and feeds it to setup qualification', () => {
      const config = ConfigService.from({
        ...baseEnvironment,
        LADDER_MARKETS: JSON.stringify([item({ sellOnlyFrom: '2026-12-11T00:00:00Z' })]),
      });

      expect(config.ladder[0]?.sellOnlyFrom).toBe(1_796_947_200n);
      expect(config.setup.sellOnlyFrom).toEqual(new Map([[marketId, 1_796_947_200n]]));
    });

    test('leaves sellOnlyFrom absent when omitted', () => {
      const config = ConfigService.from({
        ...baseEnvironment,
        LADDER_MARKETS: JSON.stringify([item()]),
      });

      expect(config.ladder[0]).not.toHaveProperty('sellOnlyFrom');
    });

    test.each([
      ['no zone', '2026-12-11T00:00:00', 'must be a UTC timestamp such as 2026-12-11T00:00:00Z'],
      ['an offset', '2026-12-11T00:00:00+01:00', 'must be a UTC timestamp'],
      ['a date only', '2026-12-11', 'must be a UTC timestamp'],
      ['fractional seconds', '2026-12-11T00:00:00.000Z', 'must be a UTC timestamp'],
      ['a day the month lacks', '2026-02-30T00:00:00Z', 'must be a UTC timestamp'],
      ['an hour past the day', '2026-12-11T24:00:00Z', 'must be a UTC timestamp'],
      ['a number token', 1_796_947_200, 'must be a UTC timestamp'],
      ['the epoch', '1970-01-01T00:00:00Z', 'must be positive'],
    ])('rejects sellOnlyFrom with %s at its own path', (_name, sellOnlyFrom, reason) => {
      expect(() =>
        ConfigService.from({
          ...baseEnvironment,
          LADDER_MARKETS: JSON.stringify([item({ sellOnlyFrom })]),
        }),
      ).toThrow(`ladder[0].sellOnlyFrom ${reason}`);
    });

    test('rejects sellOnlyFrom beside debt, which a market that stops buying could not repay', () => {
      expect(() =>
        ConfigService.from({
          ...baseEnvironment,
          LADDER_MARKETS: JSON.stringify([
            item({
              sellOnlyFrom: '2026-12-11T00:00:00Z',
              debt: { maximumDebtUnits: '5', stopBorrowingBeforeMaturitySeconds: '0' },
            }),
          ]),
        }),
      ).toThrow('ladder[0].debt cannot be set with sellOnlyFrom');
    });
  });

  test('defaults to an empty list and loads a root YAML ladder list', async () => {
    expect(ConfigService.from(baseEnvironment).ladder).toEqual([]);
    const directory = await mkdtemp(join(tmpdir(), 'ladder-config-'));
    directories.push(directory);
    const path = join(directory, 'quoter-bot.yaml');
    const yamlItem = Object.entries(item())
      .map(([key, value]) => `    ${key}: '${value}'`)
      .join('\n');
    await writeFile(path, `ladder:\n  -\n${yamlItem}\n`);
    const config = await ConfigService.load(baseEnvironment, { configPath: path });
    expect(config.ladder).toEqual([
      expect.objectContaining({
        marketId,
        rungCount: 3,
        spreadBps: 200n,
        minimumOfferAssets: 1n,
        groupMode: 'shared-rung',
      }),
    ]);
  });

  test('LADDER_MARKETS replaces a semantically invalid YAML ladder as a whole', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ladder-config-'));
    directories.push(directory);
    const path = join(directory, 'operator.yaml');
    await writeFile(path, 'ladder:\n  - unsupported: value\n    spreadBps: 1.5\n');
    const config = await ConfigService.load(
      { ...baseEnvironment, LADDER_MARKETS: JSON.stringify([item()]) },
      { configPath: path },
    );
    expect(config.ladder).toHaveLength(1);
  });

  test.each([
    ['malformed', '['],
    ['unknown field', JSON.stringify([item({ unsupported: 'private' })])],
    ['non-allowlisted market', JSON.stringify([item({ marketId: secondMarketId })])],
    ['duplicate market', JSON.stringify([item(), item()])],
    ['number token', JSON.stringify([item({ spreadBps: 200 })])],
  ])('rejects %s LADDER_MARKETS input', (_name, value) => {
    expect(() => ConfigService.from({ ...baseEnvironment, LADDER_MARKETS: value })).toThrow();
  });

  test('rejects malformed integer strings and invalid domain values', () => {
    expect(() =>
      ConfigService.from({
        ...baseEnvironment,
        LADDER_MARKETS: JSON.stringify([item({ stepBps: '1e2' })]),
      }),
    ).toThrow('must be an integer');
    expect(() =>
      ConfigService.from({
        ...baseEnvironment,
        LADDER_MARKETS: JSON.stringify([item({ spreadBps: '201' })]),
      }),
    ).toThrow('must be even');
    expect(() =>
      ConfigService.from({
        ...baseEnvironment,
        LADDER_MARKETS: JSON.stringify([
          item({ lowerRateBudgetAssets: '100', minimumOfferAssets: '101' }),
        ]),
      }),
    ).toThrow('lowerRateBudgetAssets must be zero or at least minimumOfferAssets');
  });

  test('caps the derived book-crossed cooldown at the interval limit', () => {
    const config = ConfigService.from({
      ...baseEnvironment,
      LADDER_MARKETS: JSON.stringify([item({ loopIntervalSeconds: '2147483' })]),
    });

    expect(config.ladder[0]?.bookCrossedCooldownSeconds).toBe(2_147_483);
  });

  test('honours an explicitly configured book-crossed cooldown', () => {
    const config = ConfigService.from({
      ...baseEnvironment,
      LADDER_MARKETS: JSON.stringify([item({ bookCrossedCooldownSeconds: '600' })]),
    });

    expect(config.ladder[0]?.bookCrossedCooldownSeconds).toBe(600);
  });

  test('rejects a non-positive or malformed book-crossed cooldown at its own field path', () => {
    for (const value of ['0', '-1', 'x']) {
      expect(() =>
        ConfigService.from({
          ...baseEnvironment,
          LADDER_MARKETS: JSON.stringify([item({ bookCrossedCooldownSeconds: value })]),
        }),
      ).toThrow('ladder[0].bookCrossedCooldownSeconds');
    }
  });

  test('loads a same-market bootstrap and ladder whatever the bootstrap floor', () => {
    const config = ConfigService.from({
      ...baseEnvironment,
      BOOTSTRAP_MARKETS: JSON.stringify([bootstrapItem({ minimumRateBps: '200' })]),
      LADDER_MARKETS: JSON.stringify([item({ minimumRateBps: '200' })]),
    });

    expect(config.bootstrap[0]?.minimumRateBps).toBe(200n);
    expect(config.ladder[0]?.minimumRateBps).toBe(200n);
  });
});

describe('shared ladder', () => {
  const { marketId: _, ...sharedFields } = item();
  const twoMarkets = { ...baseEnvironment, MARKET_IDS: `${marketId},${secondMarketId}` };
  const load = (ladder: unknown) =>
    ConfigService.from({ ...twoMarkets, LADDER_MARKETS: JSON.stringify(ladder) });
  const loadYaml = async (ladder: unknown) => {
    const directory = await mkdtemp(join(tmpdir(), 'shared-ladder-'));
    directories.push(directory);
    const path = join(directory, 'quoter-bot.yaml');
    await writeFile(path, stringify({ ladder }));
    return ConfigService.load(twoMarkets, { configPath: path });
  };

  test('gives every listed market the shared fields, each replaceable per market', async () => {
    const config = await loadYaml({
      ...sharedFields,
      markets: [{ marketId }, { marketId: secondMarketId, targetMarketExposureAssets: '1' }],
    });

    expect(config.ladder.map((market) => market.marketId)).toEqual([marketId, secondMarketId]);
    expect(config.ladder.map((market) => market.spreadBps)).toEqual([200n, 200n]);
    expect(config.ladder.map((market) => market.targetMarketExposureAssets)).toEqual([20n, 1n]);
  });

  test('derives a default from the merged entry, not the shared fields', () => {
    const config = load({
      ...sharedFields,
      markets: [{ marketId }, { marketId: secondMarketId, loopIntervalSeconds: '60' }],
    });

    expect(config.ladder.map((market) => market.bookCrossedCooldownSeconds)).toEqual([10_800, 180]);
  });

  test('quotes only the listed markets, not the whole allowlist', () => {
    const config = load({ ...sharedFields, markets: [{ marketId: secondMarketId }] });

    expect(config.ladder.map((market) => market.marketId)).toEqual([secondMarketId]);
  });

  test('replaces every inherited rate component with centerRateBps', () => {
    const config = load({
      ...sharedFields,
      quotePremiumBps: '25',
      maturityPremium: { shape: 'linear', premiumPerYearBps: '50' },
      markets: [{ marketId }, { marketId: secondMarketId, centerRateBps: '500' }],
    });

    expect(config.ladder[0]).toMatchObject({
      targetRate: { strategy: 'variable_rate_avg' },
      quotePremiumBps: 25n,
      maturityPremium: { premiumPerYearBps: 50n },
    });
    expect(config.ladder[1]?.targetRate).toEqual({ strategy: 'hardcoded', hardcodedRateBps: 500n });
    expect(config.ladder[1]?.quotePremiumBps).toBe(0n);
    expect(config.ladder[1]?.maturityPremium).toBeUndefined();
  });

  test('accepts centerRateBps on a list entry', () => {
    const { quotePremiumBps: _premium, ...entry } = item({ centerRateBps: '500' });
    const config = load([entry]);

    expect(config.ladder[0]?.targetRate).toEqual({ strategy: 'hardcoded', hardcodedRateBps: 500n });
  });

  test('rejects centerRateBps beside a rate field it replaces', () => {
    for (const field of ['targetRate', 'quotePremiumBps', 'maturityPremium'] as const) {
      const value = {
        targetRate: { strategy: 'variable_rate_avg' },
        quotePremiumBps: '0',
        maturityPremium: { shape: 'linear', premiumPerYearBps: '50' },
      }[field];
      expect(() =>
        load({ ...sharedFields, markets: [{ marketId, centerRateBps: '480', [field]: value }] }),
      ).toThrow(`ladder.markets[0].${field} cannot be set with centerRateBps`);
    }
  });

  test('rejects a non-positive centerRateBps at its own path', () => {
    expect(() => load({ ...sharedFields, markets: [{ marketId, centerRateBps: '0' }] })).toThrow(
      'ladder.markets[0].centerRateBps must be positive',
    );
  });

  test('rejects per-market fields at the shared level', () => {
    for (const [field, value] of [
      ['marketId', marketId],
      ['inventorySkew', { unitsPerStep: '10' }],
      ['debt', { maximumDebtUnits: '10', stopBorrowingBeforeMaturitySeconds: '0' }],
      ['sellOnlyFrom', '2026-12-11T00:00:00Z'],
      ['centerRateBps', '480'],
    ] as const) {
      expect(() => load({ ...sharedFields, [field]: value, markets: [{ marketId }] })).toThrow(
        new ConfigValidationError(
          'ladder',
          'unknown-key',
          'ladder contains a key that is not a shared ladder field',
        ),
      );
    }
  });

  test('names no unknown shared key, which could carry a credential', () => {
    const key = 'https://user:secret@rpc.example';
    expect(() => load({ ...sharedFields, [key]: '1', markets: [{ marketId }] })).toThrow(
      expect.objectContaining({ field: 'ladder', message: expect.not.stringContaining('secret') }),
    );
  });

  test('requires a markets list', () => {
    expect(() => load(sharedFields)).toThrow('ladder.markets must be a list');
  });

  test('names a field an entry still lacks after inheriting', () => {
    const { spreadBps: _spread, ...withoutSpread } = sharedFields;
    expect(() => load({ ...withoutSpread, markets: [{ marketId }] })).toThrow(
      'ladder.markets[0].spreadBps is required',
    );
  });

  test('loads a YAML sellOnlyFrom, which YAML leaves unquoted, on one entry only', async () => {
    const config = await loadYaml({
      ...sharedFields,
      markets: [{ marketId }, { marketId: secondMarketId, sellOnlyFrom: '2026-12-11T00:00:00Z' }],
    });

    expect(config.ladder.map((market) => market.sellOnlyFrom)).toEqual([undefined, 1_796_947_200n]);
  });

  test('loads a YAML ladder entry with a debt block', async () => {
    const debt = { maximumDebtUnits: '5000', stopBorrowingBeforeMaturitySeconds: '86400' };
    const config = await loadYaml({ ...sharedFields, markets: [{ marketId, debt }] });

    expect(config.ladder[0]?.debt).toStrictEqual({
      maximumDebtUnits: 5000n,
      stopBorrowingBeforeMaturitySeconds: 86_400,
    });
  });
});

describe('shared lend budget', () => {
  const { marketId: _, ...sharedFields } = item();
  const thirdMarketId: Hex = `0x${'88'.repeat(32)}`;
  const threeMarkets = {
    ...baseEnvironment,
    MARKET_IDS: `${marketId},${secondMarketId},${thirdMarketId}`,
  };
  const load = (ladder: unknown) =>
    ConfigService.from({ ...threeMarkets, LADDER_MARKETS: JSON.stringify(ladder) });
  const loadYaml = async (text: string) => {
    const directory = await mkdtemp(join(tmpdir(), 'shared-lend-budget-'));
    directories.push(directory);
    const path = join(directory, 'quoter-bot.yaml');
    await writeFile(path, text);
    return ConfigService.load(threeMarkets, { configPath: path });
  };
  const block = (sharedLendBudget: string, entry = '') =>
    stringify({ ladder: { ...sharedFields, markets: [] } }).replace(
      'markets: []',
      `sharedLendBudget: ${sharedLendBudget}\n  markets:\n    - marketId: "${marketId}"${entry}\n    - marketId: "${secondMarketId}"\n    - marketId: "${thirdMarketId}"`,
    );

  test('marks every member and leaves an opted-out entry an ordinary ladder', () => {
    const config = load({
      ...sharedFields,
      sharedLendBudget: true,
      markets: [
        { marketId },
        { marketId: secondMarketId },
        { marketId: thirdMarketId, sharedLendBudget: false },
      ],
    });

    expect(config.ladder.map((market) => market.sharedLendBudget)).toEqual([true, true, undefined]);
    expect(Object.keys(config.ladder[2]!)).not.toContain('sharedLendBudget');
  });

  test('lets entries opt in on their own', () => {
    const config = load({
      ...sharedFields,
      markets: [
        { marketId, sharedLendBudget: true },
        { marketId: secondMarketId, sharedLendBudget: true },
        { marketId: thirdMarketId },
      ],
    });

    expect(config.ladder.map((market) => market.sharedLendBudget)).toEqual([true, true, undefined]);
  });

  test('counts the shared budget once in the required allowance', () => {
    const shared = load({
      ...sharedFields,
      sharedLendBudget: true,
      markets: [{ marketId }, { marketId: secondMarketId }],
    });
    const separate = load({
      ...sharedFields,
      markets: [{ marketId }, { marketId: secondMarketId }],
    });

    expect(shared.setup.requiredAllowance).toBe(10n);
    expect(separate.setup.requiredAllowance).toBe(20n);
  });

  test('refuses it in the list form', () => {
    expect(() => load([item({ sharedLendBudget: true })])).toThrow(
      new ConfigValidationError(
        'ladder[0].sharedLendBudget',
        'list-form',
        'ladder[0].sharedLendBudget is only allowed when ladder is a mapping of shared fields',
      ),
    );
    expect(() => load([item({ sharedLendBudget: false })])).toThrow(
      'ladder[0].sharedLendBudget is only allowed',
    );
  });

  test('refuses a non-boolean at the path that set it', () => {
    expect(() =>
      load({ ...sharedFields, sharedLendBudget: 'true', markets: [{ marketId }] }),
    ).toThrow('ladder.sharedLendBudget must be a boolean');
    expect(() => load({ ...sharedFields, markets: [{ marketId, sharedLendBudget: 1 }] })).toThrow(
      'ladder.markets[0].sharedLendBudget must be a boolean',
    );
  });

  test('refuses a non-boolean block value even when every entry replaces it', () => {
    expect(() =>
      load({
        ...sharedFields,
        sharedLendBudget: 'true',
        markets: [
          { marketId, sharedLendBudget: true },
          { marketId: secondMarketId, sharedLendBudget: true },
        ],
      }),
    ).toThrow('ladder.sharedLendBudget must be a boolean');
  });

  test('refuses a block that enables it with no member left', () => {
    expect(() =>
      load({
        ...sharedFields,
        sharedLendBudget: true,
        markets: [{ marketId, sharedLendBudget: false }],
      }),
    ).toThrow('ladder.markets must have at least two sharedLendBudget members');
    expect(() => load({ ...sharedFields, sharedLendBudget: true, markets: [] })).toThrow(
      'ladder.markets must have at least two sharedLendBudget members',
    );
  });

  test('refuses fewer than two members', () => {
    expect(() =>
      load({
        ...sharedFields,
        markets: [{ marketId, sharedLendBudget: true }, { marketId: secondMarketId }],
      }),
    ).toThrow('ladder.markets must have at least two sharedLendBudget members');
  });

  test.each([
    ['rungCount', '2'],
    ['sizeSkewBps', '100'],
    ['higherRateBudgetAssets', '11'],
    ['minimumOfferAssets', '2'],
    ['maximumTotalExposureAssets', '21'],
  ])('refuses members that disagree on %s', (field, value) => {
    expect(() =>
      load({
        ...sharedFields,
        sharedLendBudget: true,
        markets: [{ marketId }, { marketId: secondMarketId, [field]: value }],
      }),
    ).toThrow(
      new ConfigValidationError(
        `ladder.markets[1].${field}`,
        'member-disagrees',
        `ladder.markets[1].${field} must equal ladder.markets[0].${field}, since both share one lend budget`,
      ),
    );
  });

  test('lets members differ on per-market fields', () => {
    const config = load({
      ...sharedFields,
      sharedLendBudget: true,
      markets: [
        { marketId, lowerRateBudgetAssets: '5', centerRateBps: '500' },
        { marketId: secondMarketId, targetMarketExposureAssets: '15', spreadBps: '100' },
      ],
    });

    expect(config.ladder.map((market) => market.sharedLendBudget)).toEqual([true, true]);
  });

  test('refuses a member with per-book groups or a debt block', () => {
    expect(() =>
      load({
        ...sharedFields,
        sharedLendBudget: true,
        markets: [{ marketId }, { marketId: secondMarketId, groupMode: 'per-book' }],
      }),
    ).toThrow('ladder.markets[1].groupMode must be shared-rung with sharedLendBudget');
    expect(() =>
      load({
        ...sharedFields,
        sharedLendBudget: true,
        markets: [
          { marketId },
          {
            marketId: secondMarketId,
            debt: { maximumDebtUnits: '10', stopBorrowingBeforeMaturitySeconds: '0' },
          },
        ],
      }),
    ).toThrow('ladder.markets[1].debt cannot be set with sharedLendBudget');
  });

  test('accepts a debt block on an entry that opts out', () => {
    const debt = { maximumDebtUnits: '10', stopBorrowingBeforeMaturitySeconds: '0' };
    const config = load({
      ...sharedFields,
      sharedLendBudget: true,
      markets: [
        { marketId },
        { marketId: secondMarketId },
        { marketId: thirdMarketId, sharedLendBudget: false, debt },
      ],
    });

    expect(config.ladder[2]?.debt).toBeDefined();
  });

  test('loads unquoted YAML true and false', async () => {
    const config = await loadYaml(block('true', '\n      sharedLendBudget: false'));

    expect(config.ladder.map((market) => market.sharedLendBudget)).toEqual([undefined, true, true]);
    await expect(loadYaml(block('false'))).resolves.toBeDefined();
  });

  test.each([
    ['quoted', "'true'"],
    ['title case', 'True'],
    ['yes', 'yes'],
    ['integer', '1'],
  ])('rejects a %s YAML sharedLendBudget', async (_name, spelling) => {
    await expect(loadYaml(block(spelling))).rejects.toThrow(
      'ladder.sharedLendBudget must be a boolean',
    );
    await expect(loadYaml(block('true', `\n      sharedLendBudget: ${spelling}`))).rejects.toThrow(
      'ladder.markets[0].sharedLendBudget must be a boolean',
    );
  });
});

describe('collateral spread', () => {
  const { marketId: _, ...sharedFields } = item();
  const twoMarkets = { ...baseEnvironment, MARKET_IDS: `${marketId},${secondMarketId}` };
  const weth: Address = '0x4200000000000000000000000000000000000006';
  const cbBtc: Address = '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf';
  const unlisted: Address = '0x9999999999999999999999999999999999999999';
  const collaterals = (first: readonly Address[], second: readonly Address[] = [weth]) =>
    new Map<Hex, readonly Address[]>([
      [marketId, first],
      [secondMarketId, second],
    ]);
  const parse = (ladder: unknown, marketCollaterals?: ReadonlyMap<Hex, readonly Address[]>) =>
    ladderConfigsValue(ladder, [marketId, secondMarketId], marketCollaterals);
  const spreads = { default: '30', [weth]: '0', [cbBtc.toLowerCase()]: '10' };

  test('adds the spread of each market collateral to its quote premium', () => {
    const configs = parse(
      {
        ...sharedFields,
        quotePremiumBps: '5',
        collateralSpreadBps: spreads,
        markets: [{ marketId }, { marketId: secondMarketId }],
      },
      collaterals([cbBtc], [weth]),
    );

    expect(configs.map((config) => config.quotePremiumBps)).toEqual([15n, 5n]);
  });

  test('takes the highest spread among a market collaterals, defaulting the unlisted', () => {
    const configs = parse(
      { ...sharedFields, collateralSpreadBps: spreads, markets: [{ marketId }] },
      collaterals([weth, cbBtc, unlisted]),
    );

    expect(configs[0]?.quotePremiumBps).toBe(30n);
  });

  test('accepts a negative spread', () => {
    const configs = parse(
      { ...sharedFields, collateralSpreadBps: { [weth]: '-10' }, markets: [{ marketId }] },
      collaterals([weth]),
    );

    expect(configs[0]?.quotePremiumBps).toBe(-10n);
  });

  test('refuses a collateral with no spread and no default', () => {
    expect(() =>
      parse(
        { ...sharedFields, collateralSpreadBps: { [weth]: '0' }, markets: [{ marketId }] },
        collaterals([unlisted]),
      ),
    ).toThrow(
      `ladder.markets[0].collateralSpreadBps has no spread for collateral ${unlisted} and no default`,
    );
  });

  test('refuses a token key that is not an address, or one repeated in another case', () => {
    expect(() =>
      parse(
        { ...sharedFields, collateralSpreadBps: { weth: '0' }, markets: [{ marketId }] },
        collaterals([weth]),
      ),
    ).toThrow('keys must be collateral token addresses or default');
    expect(() =>
      parse(
        {
          ...sharedFields,
          collateralSpreadBps: { [cbBtc]: '0', [cbBtc.toLowerCase()]: '1' },
          markets: [{ marketId }],
        },
        collaterals([cbBtc]),
      ),
    ).toThrow('must not repeat a token');
  });

  test('refuses a listed token no priced market has, such as a mistyped address', () => {
    const typo = `${weth.slice(0, -1)}7`;
    expect(() =>
      parse(
        {
          ...sharedFields,
          collateralSpreadBps: { default: '30', [typo]: '0' },
          markets: [{ marketId }],
        },
        collaterals([weth]),
      ),
    ).toThrow(
      `ladder.collateralSpreadBps lists ${typo}, which is no collateral of a market it prices`,
    );
  });

  test('checks each list entry table on its own', () => {
    const typo = `${weth.slice(0, -1)}7`;
    const entry = (id: Hex, table: Record<string, string>) => ({
      ...item({ marketId: id }),
      collateralSpreadBps: table,
    });
    expect(() =>
      parse(
        [
          entry(marketId, { default: '30', [cbBtc]: '10' }),
          entry(secondMarketId, { default: '30', [typo]: '0' }),
        ],
        collaterals([cbBtc], [weth]),
      ),
    ).toThrow(
      `ladder[1].collateralSpreadBps lists ${typo}, which is no collateral of a market it prices`,
    );
  });

  test('lets an entry replace the shared table', () => {
    const configs = parse(
      {
        ...sharedFields,
        collateralSpreadBps: spreads,
        markets: [{ marketId, collateralSpreadBps: { default: '50' } }],
      },
      collaterals([weth]),
    );

    expect(configs[0]?.quotePremiumBps).toBe(50n);
  });

  test('drops the spread and its collateral read for a centered market', () => {
    const ladder = {
      ...sharedFields,
      collateralSpreadBps: { default: '30', [weth]: '0' },
      markets: [{ marketId, centerRateBps: '500' }, { marketId: secondMarketId }],
    };

    expect(ladderCollateralMarketIds(ladder)).toEqual([secondMarketId]);
    expect(parse(ladder, new Map([[secondMarketId, [weth]]]))[0]?.quotePremiumBps).toBe(0n);
    expect(() =>
      parse({
        ...ladder,
        markets: [{ marketId, centerRateBps: '500', collateralSpreadBps: spreads }],
      }),
    ).toThrow('ladder.markets[0].collateralSpreadBps cannot be set with centerRateBps');
  });

  test('reads collateral at load for exactly the markets a spread prices', async () => {
    const requests: unknown[] = [];
    const config = await ConfigService.load(
      {
        ...twoMarkets,
        LADDER_MARKETS: JSON.stringify({
          ...sharedFields,
          collateralSpreadBps: { default: '30', [cbBtc]: '10' },
          markets: [{ marketId: secondMarketId }],
        }),
      },
      {
        cwd: await mkdtemp(join(tmpdir(), 'collateral-spread-')),
        readMarketCollaterals: async (request) => {
          requests.push(request);
          return new Map([[secondMarketId, [cbBtc]]]);
        },
      },
    );

    expect(requests).toEqual([
      {
        chainId: 8453,
        endpoints: [rpcEndpoint(base, 'https://rpc.example')],
        midnight: baseEnvironment.MIDNIGHT_ADDRESS,
        requestTimeoutMs: 10_000,
        marketIds: [secondMarketId],
      },
    ]);
    expect(config.ladder[0]?.quotePremiumBps).toBe(10n);
  });

  test('passes the ordered authenticated named stack to the collateral reader', async () => {
    let observed:
      | Parameters<NonNullable<ConfigurationLoadOptions['readMarketCollaterals']>>[0]
      | undefined;
    const config = await ConfigService.load(
      {
        ...twoMarkets,
        RPC_URL: undefined,
        RPC_PROVIDERS: 'alchemy,erpc',
        ALCHEMY_API_KEY: 'alchemy-key',
        ERPC_BASE_URL: 'https://bots-rpc.example',
        ERPC_POOL: 'realtime',
        ERPC_SECRET: 'erpc-secret',
        LADDER_MARKETS: JSON.stringify({
          ...sharedFields,
          collateralSpreadBps: { default: '30', [cbBtc]: '10' },
          markets: [{ marketId: secondMarketId }],
        }),
      },
      {
        cwd: await mkdtemp(join(tmpdir(), 'collateral-spread-')),
        readMarketCollaterals: async (request) => {
          observed = request;
          return new Map([[secondMarketId, [cbBtc]]]);
        },
      },
    );

    expect(observed?.endpoints).toBe(config.endpoints);
    expect(
      observed?.endpoints.map(({ source, request }) => ({ source, headers: request?.headers })),
    ).toEqual([
      { source: { kind: 'alchemy' }, headers: { Authorization: 'Bearer alchemy-key' } },
      {
        source: { kind: 'erpc', pool: 'realtime' },
        headers: { 'X-ERPC-Secret-Token': 'erpc-secret' },
      },
    ]);
  });

  test('names an unallowlisted market before reading its collateral', async () => {
    const stray: Hex = `0x${'88'.repeat(32)}`;
    await expect(
      ConfigService.load(
        {
          ...twoMarkets,
          LADDER_MARKETS: JSON.stringify({
            ...sharedFields,
            collateralSpreadBps: { default: '30' },
            markets: [{ marketId: stray }],
          }),
        },
        {
          cwd: await mkdtemp(join(tmpdir(), 'collateral-spread-')),
          readMarketCollaterals: () => Promise.reject(new Error('unexpected read')),
        },
      ),
    ).rejects.toThrow('ladder.markets[0].marketId must be allowlisted');
  });

  test('reads no collateral when no spread is configured', async () => {
    const config = await ConfigService.load(
      {
        ...twoMarkets,
        LADDER_MARKETS: JSON.stringify({ ...sharedFields, markets: [{ marketId }] }),
      },
      {
        cwd: await mkdtemp(join(tmpdir(), 'collateral-spread-')),
        readMarketCollaterals: () => Promise.reject(new Error('unexpected read')),
      },
    );

    expect(config.ladder).toHaveLength(1);
  });

  test('fails loud when a spread needs collateral and no reader is wired', () => {
    expect(() =>
      ConfigService.from({
        ...twoMarkets,
        LADDER_MARKETS: JSON.stringify({
          ...sharedFields,
          collateralSpreadBps: spreads,
          markets: [{ marketId }],
        }),
      }),
    ).toThrow('ladder.markets[0].collateralSpreadBps has no collateral to price');
  });
});
