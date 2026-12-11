import type { Address, Hex } from 'viem';

import type { LadderDebtConfig } from '../domain/debt-ceiling';
import type { InventorySkewConfig, LadderConfig, ValidLadderConfig } from '../domain/ladder';
import type { MaturityPremiumConfig } from '../domain/maturity-premium';
import type { BootstrapConfig, ValidBootstrapConfig } from '../domain/position-bootstrap';
import type { TargetRateConfigured, TargetRateStrategyConfig } from '../domain/target-rate';

import { isBytes32, normalizeBytes32 } from '../domain/bytes32';
import {
  assertLadderShapeAtReference,
  MAX_MONITOR_INTERVAL_SECONDS,
  SHARED_LEND_BUDGET_FIELDS,
  validateLadderConfig,
} from '../domain/ladder';
import {
  hasAttainableMaturityPremiumBps,
  highestReachableMaturityPremiumBps,
} from '../domain/maturity-premium';
import { validateBootstrapConfig } from '../domain/position-bootstrap';
import {
  BootstrapConfigurationError,
  LadderConfigurationError,
  ConfigValidationError,
} from '../errors';

/** Minimal string environment shape used by pure market-id parsing. */
type MarketCollectionEnvironment = Record<string, string | undefined>;

/**
 * Validates and canonicalizes one market identifier without loading runtime providers.
 * @param value - Untrusted candidate market identifier.
 * @param name - Stable field path used in sanitized validation errors.
 * @returns The canonical lower-case bytes32 identifier.
 */
export const parseBytes32 = (value: string, name: string): Hex => {
  if (!isBytes32(value)) {
    throw new ConfigValidationError(
      name,
      'invalid-bytes32',
      `${name} must be a 0x-prefixed 32-byte hex value`,
    );
  }
  return normalizeBytes32(value);
};

/**
 * Parses an ordered comma-separated market allowlist without provider, logging, or secret access.
 * @param environment - String boundary containing the named list.
 * @param name - Environment field to parse and identify in sanitized failures.
 * @param requiredList - Whether the ordered list must contain at least one identifier.
 * @returns Canonical unique identifiers in source order.
 */
export const hexListValue = (
  environment: MarketCollectionEnvironment,
  name: string,
  requiredList: boolean,
): Hex[] => {
  const raw = environment[name]?.trim() ?? '';
  const values = raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (requiredList && values.length === 0) {
    throw new ConfigValidationError(
      name,
      'empty-list',
      `${name} must contain at least one market id`,
    );
  }
  let normalized: Hex[];
  try {
    normalized = values.map((value) => parseBytes32(value, name));
  } catch {
    throw new ConfigValidationError(
      name,
      'invalid-list-item',
      `${name} must contain 0x-prefixed 32-byte hex values`,
    );
  }
  if (new Set(normalized).size !== normalized.length) {
    throw new ConfigValidationError(name, 'duplicate', `${name} must not contain duplicates`);
  }
  return normalized;
};

const BOOTSTRAP_MARKET_FIELDS = [
  'marketId',
  'targetRate',
  'creditTarget',
  'acceptanceAssets',
  'offerSize',
  'premiumBps',
  'maturityPremium',
  'maximumMarketExposure',
  'maximumTotalExposure',
  'minimumRateBps',
  'maximumRateBps',
  'autoRefill',
] as const;

const LADDER_MARKET_FIELDS = [
  'marketId',
  'targetRate',
  'quotePremiumBps',
  'maturityPremium',
  'spreadBps',
  'stepBps',
  'rungCount',
  'sizeSkewBps',
  'lowerRateBudgetAssets',
  'higherRateBudgetAssets',
  'targetMarketExposureAssets',
  'maximumTotalExposureAssets',
  'minimumOfferAssets',
  'groupMode',
  'loopIntervalSeconds',
  'bookCrossedCooldownSeconds',
  'movementToleranceBps',
  'minimumRateBps',
  'maximumRateBps',
  'inventorySkew',
  'debt',
  'sellOnlyFrom',
] as const;

/** Per-market fields only an entry of the shared form may set, since a market cannot unset them. */
const LADDER_ENTRY_ONLY_FIELDS = ['marketId', 'inventorySkew', 'debt', 'sellOnlyFrom'] as const;

/** Rate fields `centerRateBps` replaces, so an entry setting it may set none of them. */
const CENTER_RATE_REPLACED_FIELDS = [
  'targetRate',
  'quotePremiumBps',
  'maturityPremium',
  'collateralSpreadBps',
] as const;

/**
 * The collateral tokens a `collateralSpreadBps` prices for each market: every collateral the chain
 * reports except the market's own loan token, which a loan-as-collateral market also lists.
 */
export type MarketCollaterals = ReadonlyMap<Hex, readonly Address[]>;

const plainRecord = (value: unknown, field: string): Record<string, unknown> => {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new ConfigValidationError(field, 'wrong-type', `${field} must be an object`);
  }
  return value as Record<string, unknown>;
};

const integerBigInt = (value: unknown, field: string, signed: boolean) => {
  if (typeof value !== 'string') {
    throw new ConfigValidationError(field, 'invalid-integer', `${field} must be an integer`);
  }
  const syntax = signed ? /^-?\d+$/ : /^\d+$/;
  if (!syntax.test(value)) {
    throw new ConfigValidationError(field, 'invalid-integer', `${field} must be an integer`);
  }
  return BigInt(value);
};

const targetRateStrategyValue = (value: unknown, field: string): TargetRateStrategyConfig => {
  if (value === undefined) return { strategy: 'variable_rate_avg' };
  const targetRate = plainRecord(value, field);
  if (typeof targetRate.strategy !== 'string') {
    throw new ConfigValidationError(
      `${field}.strategy`,
      'wrong-type',
      `${field}.strategy must be a string`,
    );
  }
  if (targetRate.strategy === 'variable_rate_avg') {
    if (Object.keys(targetRate).some((key) => key !== 'strategy')) {
      throw new ConfigValidationError(field, 'unknown-key', `${field} contains an unsupported key`);
    }
    return { strategy: 'variable_rate_avg' };
  }
  if (targetRate.strategy !== 'hardcoded') {
    throw new ConfigValidationError(
      `${field}.strategy`,
      'invalid-strategy',
      `${field}.strategy must be variable_rate_avg or hardcoded`,
    );
  }
  if (Object.keys(targetRate).some((key) => key !== 'strategy' && key !== 'hardcodedRateBps')) {
    throw new ConfigValidationError(field, 'unknown-key', `${field} contains an unsupported key`);
  }
  if (targetRate.hardcodedRateBps === undefined) {
    throw new ConfigValidationError(
      `${field}.hardcodedRateBps`,
      'missing',
      `${field}.hardcodedRateBps is required`,
    );
  }
  const hardcodedRateBps = integerBigInt(
    targetRate.hardcodedRateBps,
    `${field}.hardcodedRateBps`,
    false,
  );
  if (hardcodedRateBps <= 0n) {
    throw new ConfigValidationError(
      `${field}.hardcodedRateBps`,
      'out-of-range',
      `${field}.hardcodedRateBps must be positive`,
    );
  }
  return { strategy: 'hardcoded', hardcodedRateBps };
};

const maturityPremiumValue = (value: unknown, field: string): MaturityPremiumConfig | undefined => {
  if (value === undefined) return undefined;
  const maturityPremium = plainRecord(value, field);
  if (
    Object.keys(maturityPremium).some(
      (key) => key !== 'shape' && key !== 'premiumPerYearBps' && key !== 'maximumPremiumBps',
    )
  ) {
    throw new ConfigValidationError(field, 'unknown-key', `${field} contains an unsupported key`);
  }
  if (typeof maturityPremium.shape !== 'string') {
    throw new ConfigValidationError(
      `${field}.shape`,
      'wrong-type',
      `${field}.shape must be a string`,
    );
  }
  if (maturityPremium.shape !== 'linear') {
    throw new ConfigValidationError(
      `${field}.shape`,
      'invalid-shape',
      `${field}.shape must be linear`,
    );
  }
  if (maturityPremium.premiumPerYearBps === undefined) {
    throw new ConfigValidationError(
      `${field}.premiumPerYearBps`,
      'missing',
      `${field}.premiumPerYearBps is required`,
    );
  }
  const premiumPerYearBps = integerBigInt(
    maturityPremium.premiumPerYearBps,
    `${field}.premiumPerYearBps`,
    false,
  );
  const maximumPremiumBps =
    maturityPremium.maximumPremiumBps === undefined
      ? undefined
      : integerBigInt(maturityPremium.maximumPremiumBps, `${field}.maximumPremiumBps`, false);
  return {
    shape: 'linear',
    premiumPerYearBps,
    ...(maximumPremiumBps === undefined ? {} : { maximumPremiumBps }),
  };
};

const exactRecord = <Field extends string>(
  value: unknown,
  prefix: string,
  { fields, optionalFields = [] }: { fields: readonly Field[]; optionalFields?: readonly Field[] },
) => {
  const record = plainRecord(value, prefix);
  const keys = Object.keys(record);
  if (keys.some((key) => key === '__proto__' || key === 'constructor' || key === 'prototype')) {
    throw new ConfigValidationError(prefix, 'unsafe-key', `${prefix} contains an unsafe key`);
  }
  if (keys.some((key) => !fields.includes(key as Field))) {
    throw new ConfigValidationError(prefix, 'unknown-key', `${prefix} contains an unsupported key`);
  }
  const missing = fields.find(
    (field) => !optionalFields.includes(field) && record[field] === undefined,
  );
  if (missing !== undefined) {
    throw new ConfigValidationError(
      `${prefix}.${missing}`,
      'missing',
      `${prefix}.${missing} is required`,
    );
  }
  return record;
};

const INVENTORY_SKEW_FIELDS = ['unitsPerStep', 'neutralCredit', 'maxSkewBps'] as const;

const inventorySkewValue = (value: unknown, field: string): InventorySkewConfig | undefined => {
  if (value === undefined) return undefined;
  const record = exactRecord(value, field, {
    fields: INVENTORY_SKEW_FIELDS,
    optionalFields: ['neutralCredit', 'maxSkewBps'],
  });
  const optional = (name: 'neutralCredit' | 'maxSkewBps') =>
    record[name] === undefined
      ? {}
      : { [name]: integerBigInt(record[name], `${field}.${name}`, false) };
  return {
    unitsPerStep: integerBigInt(record.unitsPerStep, `${field}.unitsPerStep`, false),
    ...optional('neutralCredit'),
    ...optional('maxSkewBps'),
  };
};

const UTC_SECOND = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

const sellOnlyFromValue = (value: unknown, field: string) => {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && UTC_SECOND.test(value)) {
    const milliseconds = Date.parse(value);
    if (
      Number.isFinite(milliseconds) &&
      new Date(milliseconds).toISOString() === value.replace('Z', '.000Z')
    )
      return BigInt(milliseconds / 1000);
  }
  throw new ConfigValidationError(
    field,
    'invalid-timestamp',
    `${field} must be a UTC timestamp such as 2026-12-11T00:00:00Z`,
  );
};

const DEBT_FIELDS = ['maximumDebtUnits', 'stopBorrowingBeforeMaturitySeconds'] as const;

const debtValue = (value: unknown, field: string): LadderDebtConfig | undefined => {
  if (value === undefined) return undefined;
  const record = exactRecord(value, field, { fields: DEBT_FIELDS });
  const stopField = `${field}.stopBorrowingBeforeMaturitySeconds`;
  const stopBorrowingBeforeMaturitySeconds = Number(
    integerBigInt(record.stopBorrowingBeforeMaturitySeconds, stopField, false),
  );
  if (!Number.isSafeInteger(stopBorrowingBeforeMaturitySeconds)) {
    throw new ConfigValidationError(
      stopField,
      'out-of-range',
      `${stopField} must be a non-negative safe integer`,
    );
  }
  return {
    maximumDebtUnits: integerBigInt(record.maximumDebtUnits, `${field}.maximumDebtUnits`, false),
    stopBorrowingBeforeMaturitySeconds,
  };
};

/**
 * Converts an exact bootstrap collection into production domain values using shared pure semantics.
 * @param value - Untrusted collection value at the JSON or YAML boundary.
 * @param allowlistedMarkets - Canonical markets allowed for this complete replacement collection.
 * @returns Validated bootstrap configurations in input order.
 */
export const bootstrapConfigsValue = (
  value: unknown,
  allowlistedMarkets: readonly Hex[],
): TargetRateConfigured<ValidBootstrapConfig>[] => {
  if (!Array.isArray(value)) {
    throw new ConfigValidationError('bootstrap', 'wrong-type', 'bootstrap must be a list');
  }
  const configs = value.map((item, index) => {
    const prefix = `bootstrap[${index}]`;
    const record = exactRecord(item, prefix, {
      fields: BOOTSTRAP_MARKET_FIELDS,
      optionalFields: ['targetRate', 'maturityPremium'],
    });
    const required = (name: (typeof BOOTSTRAP_MARKET_FIELDS)[number]) => record[name];
    const marketValue = required('marketId');
    if (typeof marketValue !== 'string') {
      throw new ConfigValidationError(
        `${prefix}.marketId`,
        'wrong-type',
        `${prefix}.marketId must be a string`,
      );
    }
    const maturityPremium = maturityPremiumValue(
      record.maturityPremium,
      `${prefix}.maturityPremium`,
    );
    const config: TargetRateConfigured<BootstrapConfig> = {
      marketId: parseBytes32(marketValue, `${prefix}.marketId`),
      targetRate: targetRateStrategyValue(record.targetRate, `${prefix}.targetRate`),
      creditTarget: integerBigInt(required('creditTarget'), `${prefix}.creditTarget`, false),
      acceptanceAssets: integerBigInt(
        required('acceptanceAssets'),
        `${prefix}.acceptanceAssets`,
        false,
      ),
      offerSize: integerBigInt(required('offerSize'), `${prefix}.offerSize`, false),
      premiumBps: integerBigInt(required('premiumBps'), `${prefix}.premiumBps`, true),
      ...(maturityPremium === undefined ? {} : { maturityPremium }),
      maximumMarketExposure: integerBigInt(
        required('maximumMarketExposure'),
        `${prefix}.maximumMarketExposure`,
        false,
      ),
      maximumTotalExposure: integerBigInt(
        required('maximumTotalExposure'),
        `${prefix}.maximumTotalExposure`,
        false,
      ),
      minimumRateBps: integerBigInt(required('minimumRateBps'), `${prefix}.minimumRateBps`, false),
      maximumRateBps: integerBigInt(required('maximumRateBps'), `${prefix}.maximumRateBps`, false),
      autoRefill: required('autoRefill') as boolean,
    };
    if (typeof config.autoRefill !== 'boolean') {
      throw new ConfigValidationError(
        `${prefix}.autoRefill`,
        'wrong-type',
        `${prefix}.autoRefill must be a boolean`,
      );
    }
    if (!allowlistedMarkets.includes(config.marketId)) {
      throw new ConfigValidationError(
        `${prefix}.marketId`,
        'not-allowlisted',
        `${prefix}.marketId must appear in markets.allowlist or MARKET_IDS`,
      );
    }
    try {
      const valid = validateBootstrapConfig(config);
      if (valid.targetRate.strategy === 'hardcoded') {
        // Reject rates unreachable under the cap and 100-year maturity limit. A transient miss
        // skips publication. Integer flooring can jump over the whole band even when the
        // continuous envelope overlaps it.
        const requestedRateBps = valid.targetRate.hardcodedRateBps + valid.premiumBps;
        const highestRequestedRateBps =
          valid.maturityPremium === undefined
            ? requestedRateBps
            : requestedRateBps + highestReachableMaturityPremiumBps(valid.maturityPremium);
        if (highestRequestedRateBps < valid.minimumRateBps) {
          throw new BootstrapConfigurationError(
            'requestedRateBps',
            'must be at least minimumRateBps',
          );
        }
        if (requestedRateBps > valid.maximumRateBps) {
          throw new BootstrapConfigurationError(
            'requestedRateBps',
            'must be at most maximumRateBps',
          );
        }
        if (
          valid.maturityPremium !== undefined &&
          !hasAttainableMaturityPremiumBps(
            valid.maturityPremium,
            valid.minimumRateBps - requestedRateBps,
            valid.maximumRateBps - requestedRateBps,
          )
        ) {
          throw new BootstrapConfigurationError(
            'requestedRateBps',
            'must be attainable between minimumRateBps and maximumRateBps',
          );
        }
      }
      return valid;
    } catch (error) {
      if (error instanceof BootstrapConfigurationError) {
        throw new ConfigValidationError(
          `${prefix}.${error.field}`,
          'invalid-bootstrap',
          `${prefix}.${error.field} ${error.reason}`,
        );
      }
      throw error;
    }
  });
  if (new Set(configs.map((config) => config.marketId)).size !== configs.length) {
    throw new ConfigValidationError(
      'bootstrap',
      'duplicate',
      'bootstrap market IDs must be unique',
    );
  }
  return configs;
};

/** Loop intervals a crossed side waits before replacing again when no cooldown is configured. */
const DEFAULT_BOOK_CROSSED_COOLDOWN_LOOPS = 3;

const safeInteger = (value: unknown, field: string) => {
  const parsed = integerBigInt(value, field, false);
  const number = Number(parsed);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new ConfigValidationError(
      field,
      'out-of-range',
      `${field} must be a positive safe integer`,
    );
  }
  return number;
};

const inheritedEntry = (
  shared: Record<string, unknown>,
  entry: Record<string, unknown>,
  prefix: string,
): Record<string, unknown> => {
  const { centerRateBps, ...own } = entry;
  if (centerRateBps === undefined) return { ...shared, ...own };
  const field = `${prefix}.centerRateBps`;
  const replaced = CENTER_RATE_REPLACED_FIELDS.find((name) => own[name] !== undefined);
  if (replaced !== undefined) {
    throw new ConfigValidationError(
      `${prefix}.${replaced}`,
      'conflict',
      `${prefix}.${replaced} cannot be set with centerRateBps`,
    );
  }
  if (integerBigInt(centerRateBps, field, false) <= 0n) {
    throw new ConfigValidationError(field, 'out-of-range', `${field} must be positive`);
  }
  const {
    maturityPremium: _maturityPremium,
    collateralSpreadBps: _collateralSpreadBps,
    ...inherited
  } = shared;
  return {
    ...inherited,
    ...own,
    targetRate: { strategy: 'hardcoded', hardcodedRateBps: centerRateBps },
    quotePremiumBps: '0',
  };
};

const sharedLendBudgetValue = (value: unknown, field: string) => {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') {
    throw new ConfigValidationError(field, 'wrong-type', `${field} must be a boolean`);
  }
  return value;
};

const sharedLadder = (value: unknown) => {
  if (typeof value !== 'object' || value === null) {
    throw new ConfigValidationError('ladder', 'wrong-type', 'ladder must be a list or a mapping');
  }
  const { markets, ...shared } = plainRecord(value, 'ladder');
  const notShared = Object.keys(shared).find(
    (key) =>
      (key !== 'collateralSpreadBps' &&
        key !== 'sharedLendBudget' &&
        !LADDER_MARKET_FIELDS.includes(key as (typeof LADDER_MARKET_FIELDS)[number])) ||
      LADDER_ENTRY_ONLY_FIELDS.includes(key as (typeof LADDER_ENTRY_ONLY_FIELDS)[number]),
  );
  if (notShared !== undefined) {
    throw new ConfigValidationError(
      'ladder',
      'unknown-key',
      'ladder contains a key that is not a shared ladder field',
    );
  }
  if (!Array.isArray(markets)) {
    throw new ConfigValidationError(
      'ladder.markets',
      'wrong-type',
      'ladder.markets must be a list',
    );
  }
  sharedLendBudgetValue(shared.sharedLendBudget, 'ladder.sharedLendBudget');
  return { markets: markets as unknown[], shared };
};

/**
 * Each market's entry with the shared fields it inherits, keyed by the path its errors name.
 * @remarks A list is the shared form with no shared fields. An entry replaces a shared field
 * whole, and `centerRateBps` replaces every inherited rate component.
 */
const ladderEntries = (value: unknown) => {
  const listed = Array.isArray(value);
  const { markets, shared } = listed ? { markets: value, shared: {} } : sharedLadder(value);
  return markets.map((item, index) => {
    const prefix = listed ? `ladder[${index}]` : `ladder.markets[${index}]`;
    const own = plainRecord(item, prefix);
    if (listed && own.sharedLendBudget !== undefined) {
      throw new ConfigValidationError(
        `${prefix}.sharedLendBudget`,
        'list-form',
        `${prefix}.sharedLendBudget is only allowed when ladder is a mapping of shared fields`,
      );
    }
    const {
      collateralSpreadBps,
      sharedLendBudget: sharedLendBudgetSetting,
      ...rest
    } = inheritedEntry(shared, own, prefix);
    const sharedLendBudget = sharedLendBudgetValue(
      sharedLendBudgetSetting,
      `${prefix}.sharedLendBudget`,
    );
    const spreadTable = `${own.collateralSpreadBps === undefined ? 'ladder' : prefix}.collateralSpreadBps`;
    return { prefix, item: rest, collateralSpreadBps, spreadTable, sharedLendBudget };
  });
};

/**
 * Refuses fewer than two `sharedLendBudget` members once the block or an entry enables it, and
 * members that disagree on a {@link SHARED_LEND_BUDGET_FIELDS} field.
 */
const assertSharedLendBudgetMembers = (
  enabledByBlock: boolean,
  members: readonly { prefix: string; config: ValidLadderConfig }[],
) => {
  const [first, ...rest] = members;
  if (!enabledByBlock && first === undefined) return;
  if (first === undefined || rest.length === 0) {
    throw new ConfigValidationError(
      'ladder.markets',
      'too-few-members',
      'ladder.markets must have at least two sharedLendBudget members',
    );
  }
  for (const { prefix, config } of rest) {
    const field = SHARED_LEND_BUDGET_FIELDS.find((name) => config[name] !== first.config[name]);
    if (field !== undefined) {
      throw new ConfigValidationError(
        `${prefix}.${field}`,
        'member-disagrees',
        `${prefix}.${field} must equal ${first.prefix}.${field}, since both share one lend budget`,
      );
    }
  }
};

const collateralSpreadValue = (value: unknown, field: string) => {
  const table = plainRecord(value, field);
  const byToken = new Map<string, bigint>();
  for (const [key, spread] of Object.entries(table)) {
    if (key === 'default') continue;
    if (!/^0x[0-9a-fA-F]{40}$/.test(key)) {
      throw new ConfigValidationError(
        field,
        'unknown-key',
        `${field} keys must be collateral token addresses or default`,
      );
    }
    const token = key.toLowerCase();
    if (byToken.has(token)) {
      throw new ConfigValidationError(field, 'duplicate', `${field} must not repeat a token`);
    }
    byToken.set(token, integerBigInt(spread, `${field}.${key}`, true));
  }
  const fallback =
    table.default === undefined
      ? undefined
      : integerBigInt(table.default, `${field}.default`, true);
  return { byToken, fallback };
};

/**
 * The highest spread among a market's collaterals, marking each listed token it priced in `priced`.
 * @throws `ConfigValidationError` when a collateral has no spread and the table has no `default`,
 * since the market list names markets to quote and skipping one would hide a mistyped token.
 */
const resolvedCollateralSpreadBps = (
  table: ReturnType<typeof collateralSpreadValue>,
  collaterals: readonly Address[] | undefined,
  { field, priced }: Readonly<{ field: string; priced: Set<string> }>,
) => {
  if (collaterals === undefined || collaterals.length === 0) {
    throw new ConfigValidationError(field, 'unavailable', `${field} has no collateral to price`);
  }
  return collaterals
    .map((collateral) => {
      const token = collateral.toLowerCase();
      const listed = table.byToken.get(token);
      if (listed !== undefined) priced.add(token);
      const spread = listed ?? table.fallback;
      if (spread === undefined) {
        throw new ConfigValidationError(
          field,
          'unpriced-collateral',
          `${field} has no spread for collateral ${collateral} and no default`,
        );
      }
      return spread;
    })
    .reduce((highest, spread) => (spread > highest ? spread : highest));
};

/**
 * Refuses a listed token that is no collateral of any market its table prices, since a mistyped
 * token key would otherwise leave the real collateral on `default` without a word.
 */
const assertEveryTokenPriced = (
  tables: ReadonlyMap<string, { tokens: Iterable<string>; priced: ReadonlySet<string> }>,
) => {
  for (const [field, { tokens, priced }] of tables) {
    const unmatched = [...tokens].find((token) => !priced.has(token));
    if (unmatched !== undefined) {
      throw new ConfigValidationError(
        field,
        'unmatched-token',
        `${field} lists ${unmatched}, which is no collateral of a market it prices`,
      );
    }
  }
};

/**
 * The ladder markets whose `collateralSpreadBps` needs their collateral read before parsing.
 * @param value - Untrusted collection value, as for {@link ladderConfigsValue}.
 * @returns Canonical market ids; an entry whose `centerRateBps` replaces its spread is excluded.
 * @throws `ConfigValidationError` for the shape errors {@link ladderConfigsValue} raises first.
 */
export const ladderCollateralMarketIds = (value: unknown): Hex[] =>
  ladderEntries(value).flatMap(({ prefix, item, collateralSpreadBps }) =>
    collateralSpreadBps === undefined || typeof item.marketId !== 'string'
      ? []
      : [parseBytes32(item.marketId, `${prefix}.marketId`)],
  );

/**
 * Converts an exact ladder collection into production domain values using shared pure semantics.
 * @param value - Untrusted collection value at the JSON or YAML boundary: a list of complete
 * market entries, or a mapping of shared fields whose `markets` entries each inherit them and may
 * replace any of them, or set `centerRateBps` to fix the market's whole center rate.
 * @param allowlistedMarkets - Canonical markets allowed for this complete replacement collection.
 * @param marketCollaterals - Collateral of every market a `collateralSpreadBps` prices; see
 * {@link ladderCollateralMarketIds}.
 * @returns Validated ladder configurations in input order; an omitted `bookCrossedCooldownSeconds`
 * defaults to three `loopIntervalSeconds`.
 * @throws `ConfigValidationError` naming the field path of the first entry, after inheriting, that
 * is malformed, not allowlisted, duplicated, unpriceable by its collateral spread, or whose full
 * ladder shape cannot fit its hard rate bounds; or when `sharedLendBudget` has fewer than two
 * members, members that disagree, or appears in a list.
 * @remarks Pure parsing and validation with no environment, provider, logging, or persistence
 * access.
 */
export const ladderConfigsValue = (
  value: unknown,
  allowlistedMarkets: readonly Hex[],
  marketCollaterals?: MarketCollaterals,
): TargetRateConfigured<ValidLadderConfig>[] => {
  const spreadTables = new Map<string, { tokens: Iterable<string>; priced: Set<string> }>();
  const entries = ladderEntries(value).map(
    ({
      prefix,
      item,
      collateralSpreadBps: collateralSpreadBpsValue,
      spreadTable,
      sharedLendBudget,
    }) => {
      const record = exactRecord(item, prefix, {
        fields: LADDER_MARKET_FIELDS,
        optionalFields: [
          'targetRate',
          'maturityPremium',
          'bookCrossedCooldownSeconds',
          'inventorySkew',
          'debt',
          'sellOnlyFrom',
        ],
      });
      const required = (name: (typeof LADDER_MARKET_FIELDS)[number]) => record[name];
      const marketValue = required('marketId');
      const groupMode = required('groupMode');
      if (typeof marketValue !== 'string' || typeof groupMode !== 'string') {
        throw new ConfigValidationError(
          prefix,
          'wrong-type',
          `${prefix} string fields must be strings`,
        );
      }
      const maturityPremium = maturityPremiumValue(
        record.maturityPremium,
        `${prefix}.maturityPremium`,
      );
      const inventorySkew = inventorySkewValue(record.inventorySkew, `${prefix}.inventorySkew`);
      const debt = debtValue(record.debt, `${prefix}.debt`);
      const sellOnlyFrom = sellOnlyFromValue(record.sellOnlyFrom, `${prefix}.sellOnlyFrom`);
      const loopIntervalSeconds = safeInteger(
        required('loopIntervalSeconds'),
        `${prefix}.loopIntervalSeconds`,
      );
      const marketId = parseBytes32(marketValue, `${prefix}.marketId`);
      if (!allowlistedMarkets.includes(marketId)) {
        throw new ConfigValidationError(
          `${prefix}.marketId`,
          'not-allowlisted',
          `${prefix}.marketId must be allowlisted`,
        );
      }
      let collateralSpreadBps = 0n;
      if (collateralSpreadBpsValue !== undefined) {
        const table = collateralSpreadValue(collateralSpreadBpsValue, spreadTable);
        const tracked = spreadTables.get(spreadTable) ?? {
          tokens: [...table.byToken.keys()],
          priced: new Set<string>(),
        };
        spreadTables.set(spreadTable, tracked);
        collateralSpreadBps = resolvedCollateralSpreadBps(table, marketCollaterals?.get(marketId), {
          field: `${prefix}.collateralSpreadBps`,
          priced: tracked.priced,
        });
      }
      const config: TargetRateConfigured<LadderConfig> = {
        marketId,
        targetRate: targetRateStrategyValue(record.targetRate, `${prefix}.targetRate`),
        quotePremiumBps:
          integerBigInt(required('quotePremiumBps'), `${prefix}.quotePremiumBps`, true) +
          collateralSpreadBps,
        ...(maturityPremium === undefined ? {} : { maturityPremium }),
        spreadBps: integerBigInt(required('spreadBps'), `${prefix}.spreadBps`, false),
        stepBps: integerBigInt(required('stepBps'), `${prefix}.stepBps`, false),
        rungCount: safeInteger(required('rungCount'), `${prefix}.rungCount`),
        sizeSkewBps: integerBigInt(required('sizeSkewBps'), `${prefix}.sizeSkewBps`, true),
        lowerRateBudgetAssets: integerBigInt(
          required('lowerRateBudgetAssets'),
          `${prefix}.lowerRateBudgetAssets`,
          false,
        ),
        higherRateBudgetAssets: integerBigInt(
          required('higherRateBudgetAssets'),
          `${prefix}.higherRateBudgetAssets`,
          false,
        ),
        targetMarketExposureAssets: integerBigInt(
          required('targetMarketExposureAssets'),
          `${prefix}.targetMarketExposureAssets`,
          false,
        ),
        maximumTotalExposureAssets: integerBigInt(
          required('maximumTotalExposureAssets'),
          `${prefix}.maximumTotalExposureAssets`,
          false,
        ),
        minimumOfferAssets: integerBigInt(
          required('minimumOfferAssets'),
          `${prefix}.minimumOfferAssets`,
          false,
        ),
        groupMode: groupMode as LadderConfig['groupMode'],
        loopIntervalSeconds,
        bookCrossedCooldownSeconds:
          record.bookCrossedCooldownSeconds === undefined
            ? Math.min(
                DEFAULT_BOOK_CROSSED_COOLDOWN_LOOPS * loopIntervalSeconds,
                MAX_MONITOR_INTERVAL_SECONDS,
              )
            : safeInteger(
                record.bookCrossedCooldownSeconds,
                `${prefix}.bookCrossedCooldownSeconds`,
              ),
        movementToleranceBps: integerBigInt(
          required('movementToleranceBps'),
          `${prefix}.movementToleranceBps`,
          false,
        ),
        minimumRateBps: integerBigInt(
          required('minimumRateBps'),
          `${prefix}.minimumRateBps`,
          false,
        ),
        maximumRateBps: integerBigInt(
          required('maximumRateBps'),
          `${prefix}.maximumRateBps`,
          false,
        ),
        ...(inventorySkew === undefined ? {} : { inventorySkew }),
        ...(debt === undefined ? {} : { debt }),
        ...(sharedLendBudget ? { sharedLendBudget: true as const } : {}),
        ...(sellOnlyFrom === undefined ? {} : { sellOnlyFrom }),
      };
      try {
        const valid = validateLadderConfig(config);
        if (valid.targetRate.strategy === 'hardcoded') {
          assertLadderShapeAtReference(valid, valid.targetRate.hardcodedRateBps);
        }
        return { prefix, config: valid };
      } catch (error) {
        if (error instanceof LadderConfigurationError) {
          throw new ConfigValidationError(
            `${prefix}.${error.field}`,
            'invalid-ladder',
            `${prefix}.${error.field} ${error.reason}`,
          );
        }
        throw error;
      }
    },
  );
  const configs = entries.map((entry) => entry.config);
  if (new Set(configs.map((config) => config.marketId)).size !== configs.length) {
    throw new ConfigValidationError('ladder', 'duplicate', 'ladder market IDs must be unique');
  }
  assertEveryTokenPriced(spreadTables);
  assertSharedLendBudgetMembers(
    !Array.isArray(value) && plainRecord(value, 'ladder').sharedLendBudget === true,
    entries.filter((entry) => entry.config.sharedLendBudget),
  );
  return configs;
};
