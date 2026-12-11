import type { RpcEndpoints } from '@repo/kit';
import type { Address, Hex } from 'viem';

import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { isAlias, isMap, isScalar, isSeq, parseDocument, visit } from 'yaml';

import type { BlueCallbackConfig } from '../application/setup/setup-check.service';
import type { Environment } from './config.utils';
import type { MarketCollaterals } from './market-collections';
import type { SupportedChainId } from './supported-chains.utils';

import { ConfigFileError, ConfigValidationError } from '../errors';

/** Combined raw configuration values and parsed bootstrap entries from YAML and environment input. */
export type ConfigurationSource = {
  values: Record<string, unknown>;
  bootstrap: unknown;
  ladder: unknown;
  acceptedLossFactor?: unknown;
  path?: string;
};

/** Optional configuration path, invocation directory, file reader, and identity-loading mode. */
export type ConfigurationLoadOptions = {
  configPath?: string;
  cwd?: string;
  fileSystem?: ConfigurationFileSystem;
  /** Selects address-only identity, keeping only the declared signing method, and loads no signer secret. */
  readOnly?: boolean;
  /** Reads a keystore password without echoing it when interactive storage is selected. */
  readPassword?: () => Promise<string>;
  /** Reads the collateral of every ladder market a `collateralSpreadBps` prices. */
  readMarketCollaterals?: MarketCollateralReader;
  /** Reads the params of the Blue Market a `callback` names. */
  readBlueMarketParams?: BlueMarketParamsReader;
  /** Loads for `return-inflows`, which runs in return mode whatever the configuration sets. */
  returnInflows?: boolean;
};

/**
 * Reads each market's collateral tokens from the configured chain.
 * @remarks Collateral is fixed by a market's id, so one read at load is exact for the process.
 */
export type MarketCollateralReader = (request: {
  chainId: number;
  endpoints: RpcEndpoints;
  midnight: Address;
  requestTimeoutMs: number;
  marketIds: readonly Hex[];
}) => Promise<MarketCollaterals>;

/**
 * Reads one Morpho Blue Market's params from the configured chain.
 * @remarks A market's params are fixed by its id, so one read at load is exact for the process.
 */
export type BlueMarketParamsReader = (request: {
  chainId: SupportedChainId;
  endpoints: RpcEndpoints;
  requestTimeoutMs: number;
  marketId: Hex;
}) => Promise<BlueCallbackConfig['marketParams']>;

type ConfigurationFileMetadata = {
  size: number;
  isFile: () => boolean;
};

type ConfigurationFileHandle = {
  stat: () => Promise<ConfigurationFileMetadata>;
  // oxlint-disable-next-line max-params -- Mirrors the positional overload of Node FileHandle.read.
  read: (
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: null,
  ) => Promise<{ bytesRead: number }>;
  close: () => Promise<void>;
};

type ConfigurationFileSystem = {
  open: (path: string, flags: number) => Promise<ConfigurationFileHandle>;
};

const MAX_CONFIGURATION_SOURCE_BYTES = 1_048_576;
const MAX_YAML_DEPTH = 64;

const nodeFileSystem: ConfigurationFileSystem = {
  open: async (path, flags) => await open(path, flags),
};

const environmentKeys = [
  'CHAIN_ID',
  'RPC_PROVIDERS',
  'RPC_URL',
  'ALCHEMY_API_KEY',
  'ERPC_BASE_URL',
  'ERPC_POOL',
  'ERPC_SECRET',
  'REFERENCE_RPC_PROVIDERS',
  'REFERENCE_RPC_URL',
  'REFERENCE_ERPC_POOL',
  'MAKER_PRIVATE_KEY',
  'KEY_STORAGE_METHOD',
  'KEYSTORE_PATH',
  'KEYSTORE_PASSWORD',
  'KEYSTORE_INTERACTIVE',
  'AWS_KMS_KEY_ID',
  'AWS_REGION',
  'MAKER_ADDRESS',
  'MIDNIGHT_ADDRESS',
  'LOAN_ASSET_ADDRESS',
  'RATIFIER_ADDRESS',
  'MARKET_IDS',
  'REFERENCE_MARKET_ID',
  'REFERENCE_LOOKBACK_SECONDS',
  'NATIVE_RESERVE_WEI',
  'SIGNER_NATIVE_RESERVE_WEI',
  'MAX_FEE_GWEI',
  'MAX_TRANSACTION_SPEND_WEI',
  'MAX_PUBLICATION_GAS',
  'MAX_PUBLICATION_DATA_BYTES',
  'MAX_CANCELLATION_GAS',
  'MAX_BATCH_CANCELLATION_GAS',
  'MAX_BATCH_CANCELLATION_DATA_BYTES',
  'MAX_RATIFICATION_GAS',
  'MAX_CONTINUOUS_FEE_CAP',
  'FINALITY',
  'KERNEL_ENROLLMENT',
  'MORPHO_API_BASE_URL',
  'ROUTER_API_BASE_URL',
  'V0_OFFER_GROUP_IDS',
  'REQUEST_TIMEOUT_MS',
  'TRANSACTION_RECEIPT_TIMEOUT_MS',
  'CALLBACK_ADDRESS',
  'CALLBACK_BLUE_MARKET_ID',
  'CALLBACK_MINIMUM_SUPPLY_ASSETS',
] as const;

const yamlKeys = {
  root: [
    'chain',
    'identity',
    'contracts',
    'apis',
    'markets',
    'setup',
    'redeemWithdrawable',
    'returnInflows',
    'returnInflowsMinimumAssets',
    'callback',
    'bootstrap',
    'ladder',
  ],
  chain: ['id', 'rpcUrl', 'archiveRpcUrl'],
  identity: [
    'makerAddress',
    'keyStorageMethod',
    'makerPrivateKey',
    'keystorePath',
    'keystorePassword',
    'keystoreInteractive',
    'awsKmsKeyId',
    'awsRegion',
  ],
  contracts: ['midnightAddress', 'loanAssetAddress', 'ratifierAddress'],
  apis: ['morphoBaseUrl', 'routerBaseUrl'],
  markets: [
    'allowlist',
    'referenceMarketId',
    'referenceLookbackSeconds',
    'v0OfferGroupIds',
    'acceptedLossFactor',
  ],
  setup: [
    'nativeReserveWei',
    'signerNativeReserveWei',
    'maxFeeGwei',
    'maxTransactionSpendWei',
    'maxPublicationGas',
    'maxPublicationDataBytes',
    'maxCancellationGas',
    'maxBatchCancellationGas',
    'maxBatchCancellationDataBytes',
    'maxRatificationGas',
    'maxContinuousFeeCap',
    'finality',
    'kernelEnrollment',
    'requestTimeoutMs',
    'transactionReceiptTimeoutMs',
  ],
  callback: ['address', 'blueMarketId', 'minimumSupplyAssets'],
  bootstrap: [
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
  ],
} as const;

/** Inputs an earlier release read, each with its YAML path; setting one now fails loud. */
const retiredKeys = [
  {
    environment: 'OFFER_CAP_KIND',
    yaml: ['markets', 'offerCapKind'],
    because: 'every offer is capped in credit units',
    see: 'Upgrading to unit-capped offers',
  },
  {
    environment: 'PRIORITY_FEE_GWEI',
    yaml: ['setup', 'priorityFeeGwei'],
    because: "the kernel tips from the chain's recent fees",
    see: 'Upgrading to the kernel',
  },
] as const;

const retiredKeyError = (field: string, retired: (typeof retiredKeys)[number]) =>
  new ConfigValidationError(
    field,
    'retired',
    `${field} was removed: ${retired.because}. Unset it; see "${retired.see}" in the README`,
  );

const rejectRetiredKeys = (environment: Environment, yaml: unknown) => {
  for (const retired of retiredKeys) {
    const { environment: key, yaml: path } = retired;
    if (environment[key] !== undefined) throw retiredKeyError(key, retired);
    const group =
      typeof yaml === 'object' && yaml !== null
        ? (yaml as Record<string, unknown>)[path[0]]
        : undefined;
    if (typeof group === 'object' && group !== null && path[1] in group) {
      throw retiredKeyError(path.join('.'), retired);
    }
  }
};

const record = (value: unknown, field: string): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ConfigValidationError(field, 'wrong-type', `${field} must be a mapping`);
  }
  return value as Record<string, unknown>;
};

const rejectUnknownKeys = (value: Record<string, unknown>, allowed: readonly string[]) => {
  if (Object.keys(value).some((key) => !allowed.includes(key))) {
    throw new ConfigFileError('unknown-key');
  }
};

const rejectUnsafeYamlNodes = (document: ReturnType<typeof parseDocument>) => {
  visit(document, {
    Node(_key, node, path) {
      if (path.length > MAX_YAML_DEPTH) throw new ConfigFileError('malformed');
      if (isAlias(node) || node.tag !== undefined) throw new ConfigFileError('malformed');
    },
    Pair(_key, pair) {
      if (
        isScalar(pair.key) &&
        (pair.key.value === '__proto__' || pair.key.value === 'constructor')
      ) {
        throw new ConfigFileError('malformed');
      }
    },
  });
};

const yamlIntegerEnvironmentKeys = new Set([
  'CHAIN_ID',
  'NATIVE_RESERVE_WEI',
  'SIGNER_NATIVE_RESERVE_WEI',
  'MAX_TRANSACTION_SPEND_WEI',
  'MAX_PUBLICATION_GAS',
  'MAX_PUBLICATION_DATA_BYTES',
  'MAX_CANCELLATION_GAS',
  'MAX_BATCH_CANCELLATION_GAS',
  'MAX_BATCH_CANCELLATION_DATA_BYTES',
  'MAX_RATIFICATION_GAS',
  'MAX_CONTINUOUS_FEE_CAP',
  'REQUEST_TIMEOUT_MS',
  'TRANSACTION_RECEIPT_TIMEOUT_MS',
  'CALLBACK_MINIMUM_SUPPLY_ASSETS',
]);

/** The root-level YAML scalars, by the environment variable that overrides each. */
const ROOT_SCALARS: Readonly<Record<string, string>> = {
  REDEEM_WITHDRAWABLE: 'redeemWithdrawable',
  RETURN_INFLOWS: 'returnInflows',
  RETURN_INFLOWS_MINIMUM_ASSETS: 'returnInflowsMinimumAssets',
};

/** Fee bounds are decimal gwei; see `positiveGweiWeiValue` in `config.utils.ts`. */
const yamlDecimalEnvironmentKeys = new Set(['MAX_FEE_GWEI']);

const scalar = (value: unknown, field: string) => {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') {
    throw new ConfigValidationError(field, 'wrong-type', `${field} must be a scalar value`);
  }
  if (typeof value === 'number' && !Number.isSafeInteger(value)) {
    throw new ConfigValidationError(
      field,
      'unsafe-number',
      `${field} must be an integer-safe value`,
    );
  }
  return String(value);
};

const stringList = (value: unknown, field: string) => {
  if (!Array.isArray(value)) {
    throw new ConfigValidationError(field, 'wrong-type', `${field} must be a list`);
  }
  return value.map((item) => scalar(item, field)).join(',');
};

const yamlSource = (input: unknown, readOnly: boolean): ConfigurationSource => {
  const root = record(input, 'configuration');
  rejectUnknownKeys(root, yamlKeys.root);
  const values: Record<string, unknown> = {};
  let acceptedLossFactor: Record<string, unknown> | undefined;

  const mapGroup = (
    groupName: keyof Pick<
      typeof yamlKeys,
      'chain' | 'identity' | 'contracts' | 'apis' | 'setup' | 'callback'
    >,
    mapping: Record<string, string>,
  ) => {
    if (root[groupName] === undefined) return;
    const group = record(root[groupName], groupName);
    rejectUnknownKeys(group, yamlKeys[groupName]);
    for (const [yamlName, environmentName] of Object.entries(mapping)) {
      if (group[yamlName] === undefined) continue;
      const value = scalar(group[yamlName], yamlName);
      if (value.trim() === '' && environmentName === 'CALLBACK_MINIMUM_SUPPLY_ASSETS') {
        throw new ConfigValidationError(
          yamlName,
          'empty',
          `${yamlName} must not be empty; remove it to leave the top-up off`,
        );
      }
      if (value === '') continue;
      if (yamlDecimalEnvironmentKeys.has(environmentName) && !/^\d+(\.\d{1,9})?$/.test(value)) {
        throw new ConfigValidationError(
          yamlName,
          'invalid-decimal',
          `${yamlName} must be a decimal number with at most nine decimal places`,
        );
      }
      if (yamlIntegerEnvironmentKeys.has(environmentName) && !/^\d+$/.test(value)) {
        throw new ConfigValidationError(
          yamlName,
          'invalid-integer',
          `${yamlName} must be a decimal integer`,
        );
      }
      values[environmentName] = value;
    }
  };

  mapGroup('chain', {
    id: 'CHAIN_ID',
    rpcUrl: 'RPC_URL',
    archiveRpcUrl: 'REFERENCE_RPC_URL',
  });
  mapGroup(
    'identity',
    readOnly
      ? { makerAddress: 'MAKER_ADDRESS', keyStorageMethod: 'KEY_STORAGE_METHOD' }
      : {
          makerAddress: 'MAKER_ADDRESS',
          keyStorageMethod: 'KEY_STORAGE_METHOD',
          makerPrivateKey: 'MAKER_PRIVATE_KEY',
          keystorePath: 'KEYSTORE_PATH',
          keystorePassword: 'KEYSTORE_PASSWORD',
          keystoreInteractive: 'KEYSTORE_INTERACTIVE',
          awsKmsKeyId: 'AWS_KMS_KEY_ID',
          awsRegion: 'AWS_REGION',
        },
  );
  mapGroup('contracts', {
    midnightAddress: 'MIDNIGHT_ADDRESS',
    loanAssetAddress: 'LOAN_ASSET_ADDRESS',
    ratifierAddress: 'RATIFIER_ADDRESS',
  });
  mapGroup('apis', {
    morphoBaseUrl: 'MORPHO_API_BASE_URL',
    routerBaseUrl: 'ROUTER_API_BASE_URL',
  });
  mapGroup('setup', {
    nativeReserveWei: 'NATIVE_RESERVE_WEI',
    signerNativeReserveWei: 'SIGNER_NATIVE_RESERVE_WEI',
    maxFeeGwei: 'MAX_FEE_GWEI',
    maxTransactionSpendWei: 'MAX_TRANSACTION_SPEND_WEI',
    maxPublicationGas: 'MAX_PUBLICATION_GAS',
    maxPublicationDataBytes: 'MAX_PUBLICATION_DATA_BYTES',
    maxCancellationGas: 'MAX_CANCELLATION_GAS',
    maxBatchCancellationGas: 'MAX_BATCH_CANCELLATION_GAS',
    maxBatchCancellationDataBytes: 'MAX_BATCH_CANCELLATION_DATA_BYTES',
    maxRatificationGas: 'MAX_RATIFICATION_GAS',
    maxContinuousFeeCap: 'MAX_CONTINUOUS_FEE_CAP',
    finality: 'FINALITY',
    kernelEnrollment: 'KERNEL_ENROLLMENT',
    requestTimeoutMs: 'REQUEST_TIMEOUT_MS',
    transactionReceiptTimeoutMs: 'TRANSACTION_RECEIPT_TIMEOUT_MS',
  });
  mapGroup('callback', {
    address: 'CALLBACK_ADDRESS',
    blueMarketId: 'CALLBACK_BLUE_MARKET_ID',
    minimumSupplyAssets: 'CALLBACK_MINIMUM_SUPPLY_ASSETS',
  });

  for (const [name, field] of Object.entries(ROOT_SCALARS)) {
    if (root[field] === undefined) continue;
    const value = scalar(root[field], field);
    if (value.trim() === '' && name === 'RETURN_INFLOWS_MINIMUM_ASSETS')
      throw new ConfigValidationError(
        field,
        'empty',
        `${field} must not be empty; remove it outside return mode`,
      );
    values[name] = value;
  }

  if (root.markets !== undefined) {
    const markets = record(root.markets, 'markets');
    rejectUnknownKeys(markets, yamlKeys.markets);
    if (markets.allowlist !== undefined)
      values.MARKET_IDS = stringList(markets.allowlist, 'markets.allowlist');
    if (markets.referenceMarketId !== undefined)
      values.REFERENCE_MARKET_ID = scalar(markets.referenceMarketId, 'markets.referenceMarketId');
    if (markets.referenceLookbackSeconds !== undefined)
      values.REFERENCE_LOOKBACK_SECONDS = scalar(
        markets.referenceLookbackSeconds,
        'markets.referenceLookbackSeconds',
      );
    if (markets.v0OfferGroupIds !== undefined)
      values.V0_OFFER_GROUP_IDS = stringList(markets.v0OfferGroupIds, 'markets.v0OfferGroupIds');
    if (markets.acceptedLossFactor !== undefined)
      acceptedLossFactor = record(markets.acceptedLossFactor, 'markets.acceptedLossFactor');
  }

  let bootstrap: unknown = [];
  if (root.bootstrap !== undefined) {
    if (!Array.isArray(root.bootstrap)) {
      throw new ConfigValidationError('bootstrap', 'wrong-type', 'bootstrap must be a list');
    }
    bootstrap = root.bootstrap.map((item) => {
      const mapped = record(item, 'bootstrap item');
      rejectUnknownKeys(mapped, yamlKeys.bootstrap);
      return mapped;
    });
  }

  return {
    values,
    bootstrap,
    ladder: root.ladder ?? [],
    ...(acceptedLossFactor ? { acceptedLossFactor } : {}),
  };
};

const parseYaml = (text: string) => {
  if (Buffer.byteLength(text, 'utf8') > MAX_CONFIGURATION_SOURCE_BYTES) {
    throw new ConfigFileError('too-large');
  }
  if (!text.trim()) throw new ConfigFileError('empty');
  try {
    const document = parseDocument(text, { schema: 'failsafe', uniqueKeys: true });
    if (document.errors.length > 0 || document.warnings.length > 0)
      throw new AggregateError([...document.errors, ...document.warnings]);
    rejectUnsafeYamlNodes(document);
    if (document.contents === null) throw new ConfigFileError('empty');
    return document;
  } catch (error) {
    if (error instanceof ConfigFileError && error.reason === 'empty') throw error;
    throw new ConfigFileError('malformed');
  }
};

const coercePlainBoolean = (node: unknown, field: string) => {
  if (node === undefined) return;
  if (
    !isScalar(node) ||
    node.type !== 'PLAIN' ||
    (node.source !== 'true' && node.source !== 'false')
  ) {
    throw new ConfigValidationError(field, 'wrong-type', `${field} must be a boolean`);
  }
  node.value = node.source === 'true';
};

const yamlDocumentValue = (
  document: ReturnType<typeof parseDocument>,
  coerceBooleans: { bootstrap: boolean; ladder: boolean },
) => {
  const root = isMap(document.contents) ? document.contents : undefined;
  const bootstrap = coerceBooleans.bootstrap ? root?.get('bootstrap', true) : undefined;
  if (isSeq(bootstrap)) {
    for (const [index, item] of bootstrap.items.entries()) {
      if (isMap(item)) {
        coercePlainBoolean(item.get('autoRefill', true), `bootstrap[${index}].autoRefill`);
      }
    }
  }
  const ladder = coerceBooleans.ladder ? root?.get('ladder', true) : undefined;
  if (isMap(ladder)) {
    coercePlainBoolean(ladder.get('sharedLendBudget', true), 'ladder.sharedLendBudget');
    const markets = ladder.get('markets', true);
    for (const [index, item] of (isSeq(markets) ? markets.items : []).entries()) {
      if (isMap(item)) {
        coercePlainBoolean(
          item.get('sharedLendBudget', true),
          `ladder.markets[${index}].sharedLendBudget`,
        );
      }
    }
  }
  try {
    return document.toJS({ maxAliasCount: 0 }) as unknown;
  } catch {
    throw new ConfigFileError('malformed');
  }
};

const yamlEnvironmentPaths: Partial<
  Record<(typeof environmentKeys)[number], readonly [string, string]>
> = {
  CHAIN_ID: ['chain', 'id'],
  RPC_URL: ['chain', 'rpcUrl'],
  REFERENCE_RPC_URL: ['chain', 'archiveRpcUrl'],
  MAKER_PRIVATE_KEY: ['identity', 'makerPrivateKey'],
  KEY_STORAGE_METHOD: ['identity', 'keyStorageMethod'],
  KEYSTORE_PATH: ['identity', 'keystorePath'],
  KEYSTORE_PASSWORD: ['identity', 'keystorePassword'],
  KEYSTORE_INTERACTIVE: ['identity', 'keystoreInteractive'],
  AWS_KMS_KEY_ID: ['identity', 'awsKmsKeyId'],
  AWS_REGION: ['identity', 'awsRegion'],
  MAKER_ADDRESS: ['identity', 'makerAddress'],
  MIDNIGHT_ADDRESS: ['contracts', 'midnightAddress'],
  LOAN_ASSET_ADDRESS: ['contracts', 'loanAssetAddress'],
  RATIFIER_ADDRESS: ['contracts', 'ratifierAddress'],
  MARKET_IDS: ['markets', 'allowlist'],
  REFERENCE_MARKET_ID: ['markets', 'referenceMarketId'],
  REFERENCE_LOOKBACK_SECONDS: ['markets', 'referenceLookbackSeconds'],
  NATIVE_RESERVE_WEI: ['setup', 'nativeReserveWei'],
  SIGNER_NATIVE_RESERVE_WEI: ['setup', 'signerNativeReserveWei'],
  MAX_FEE_GWEI: ['setup', 'maxFeeGwei'],
  MAX_TRANSACTION_SPEND_WEI: ['setup', 'maxTransactionSpendWei'],
  MAX_PUBLICATION_GAS: ['setup', 'maxPublicationGas'],
  MAX_PUBLICATION_DATA_BYTES: ['setup', 'maxPublicationDataBytes'],
  MAX_CANCELLATION_GAS: ['setup', 'maxCancellationGas'],
  MAX_BATCH_CANCELLATION_GAS: ['setup', 'maxBatchCancellationGas'],
  MAX_BATCH_CANCELLATION_DATA_BYTES: ['setup', 'maxBatchCancellationDataBytes'],
  MAX_RATIFICATION_GAS: ['setup', 'maxRatificationGas'],
  MAX_CONTINUOUS_FEE_CAP: ['setup', 'maxContinuousFeeCap'],
  FINALITY: ['setup', 'finality'],
  KERNEL_ENROLLMENT: ['setup', 'kernelEnrollment'],
  MORPHO_API_BASE_URL: ['apis', 'morphoBaseUrl'],
  ROUTER_API_BASE_URL: ['apis', 'routerBaseUrl'],
  V0_OFFER_GROUP_IDS: ['markets', 'v0OfferGroupIds'],
  REQUEST_TIMEOUT_MS: ['setup', 'requestTimeoutMs'],
  TRANSACTION_RECEIPT_TIMEOUT_MS: ['setup', 'transactionReceiptTimeoutMs'],
  CALLBACK_ADDRESS: ['callback', 'address'],
  CALLBACK_BLUE_MARKET_ID: ['callback', 'blueMarketId'],
  CALLBACK_MINIMUM_SUPPLY_ASSETS: ['callback', 'minimumSupplyAssets'],
};

type SignerEnvironmentKey =
  | 'MAKER_PRIVATE_KEY'
  | 'KEY_STORAGE_METHOD'
  | 'KEYSTORE_PATH'
  | 'KEYSTORE_PASSWORD'
  | 'KEYSTORE_INTERACTIVE'
  | 'AWS_KMS_KEY_ID'
  | 'AWS_REGION';

const signerEnvironmentKeys = new Set<SignerEnvironmentKey>([
  'MAKER_PRIVATE_KEY',
  'KEY_STORAGE_METHOD',
  'KEYSTORE_PATH',
  'KEYSTORE_PASSWORD',
  'KEYSTORE_INTERACTIVE',
  'AWS_KMS_KEY_ID',
  'AWS_REGION',
]);

const hasSignerEnvironmentOverride = (environment: Environment, key: SignerEnvironmentKey) => {
  const value = environment[key];
  if (value === undefined) return false;
  if (key === 'KEYSTORE_PASSWORD') {
    return value.length > 0 || environment.KEYSTORE_INTERACTIVE?.trim() === 'true';
  }
  return value.trim().length > 0;
};

/** Identity keys read-only mode keeps; neither is key material. */
const readOnlyIdentityKeys: ReadonlySet<string> = new Set(['MAKER_ADDRESS', 'KEY_STORAGE_METHOD']);

const signerMethodSelectors: readonly (readonly [SignerEnvironmentKey, string])[] = [
  ['MAKER_PRIVATE_KEY', 'private-key'],
  ['KEYSTORE_PATH', 'keystore'],
  ['AWS_KMS_KEY_ID', 'aws'],
];

const retainedIdentityKeysByMethod: Readonly<Record<string, readonly string[]>> = {
  'private-key': ['makerAddress', 'makerPrivateKey'],
  keystore: ['makerAddress', 'keystorePath', 'keystorePassword', 'keystoreInteractive'],
  aws: ['makerAddress', 'awsKmsKeyId', 'awsRegion'],
};

// oxlint-disable-next-line complexity
const removeOverriddenYamlValues = (input: unknown, environment: Environment) => {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return;
  const root = input as Record<string, unknown>;
  const chain = root.chain;
  if (typeof chain === 'object' && chain !== null && !Array.isArray(chain)) {
    if (environment.RPC_PROVIDERS?.trim()) {
      delete (chain as Record<string, unknown>).rpcUrl;
    }
    if (environment.REFERENCE_RPC_PROVIDERS?.trim()) {
      delete (chain as Record<string, unknown>).archiveRpcUrl;
    }
  }
  const environmentMethod = hasSignerEnvironmentOverride(environment, 'KEY_STORAGE_METHOD')
    ? environment.KEY_STORAGE_METHOD!.trim()
    : signerMethodSelectors.find(([key]) => hasSignerEnvironmentOverride(environment, key))?.[1];
  if (environmentMethod !== undefined) {
    const identity = root.identity;
    if (typeof identity === 'object' && identity !== null && !Array.isArray(identity)) {
      const yamlIdentity = identity as Record<string, unknown>;
      const retained = new Set(retainedIdentityKeysByMethod[environmentMethod] ?? ['makerAddress']);
      const yamlMethod = yamlIdentity.keyStorageMethod;
      if (typeof yamlMethod === 'string' && yamlMethod.trim() === environmentMethod)
        retained.add('keyStorageMethod');
      for (const key of yamlKeys.identity) {
        // oxlint-disable-next-line max-depth
        if (!retained.has(key)) delete yamlIdentity[key];
      }
    }
  }
  for (const key of environmentKeys) {
    if (!overridesYaml(environment, key)) continue;
    if (
      signerEnvironmentKeys.has(key as SignerEnvironmentKey) &&
      !hasSignerEnvironmentOverride(environment, key as SignerEnvironmentKey)
    )
      continue;
    const path = yamlEnvironmentPaths[key];
    if (!path) continue;
    const group = root[path[0]];
    if (typeof group === 'object' && group !== null && !Array.isArray(group)) {
      delete (group as Record<string, unknown>)[path[1]];
    }
  }
  for (const [name, field] of Object.entries(ROOT_SCALARS))
    if (rootOverride(environment, name) !== undefined) delete root[field];
  if (environment.BOOTSTRAP_MARKETS !== undefined) delete root.bootstrap;
  if (environment.LADDER_MARKETS !== undefined) delete root.ladder;
  const markets = root.markets;
  if (
    acceptedLossFactorOverride(environment) !== undefined &&
    typeof markets === 'object' &&
    markets !== null &&
    !Array.isArray(markets)
  ) {
    delete (markets as Record<string, unknown>).acceptedLossFactor;
  }
};

/**
 * Compose forwards an unset optional variable as `''`, which must not replace the YAML mapping.
 * @see https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/
 */
const acceptedLossFactorOverride = (environment: Environment) =>
  environment.ACCEPTED_LOSS_FACTOR?.trim() ? environment.ACCEPTED_LOSS_FACTOR : undefined;

/** Like `acceptedLossFactorOverride`: a blank value keeps the YAML scalar. */
const rootOverride = (environment: Environment, name: string) =>
  environment[name]?.trim() ? environment[name] : undefined;

const CALLBACK_ENVIRONMENT_KEYS: ReadonlySet<string> = new Set([
  'CALLBACK_ADDRESS',
  'CALLBACK_BLUE_MARKET_ID',
  'CALLBACK_MINIMUM_SUPPLY_ASSETS',
]);

/** Like `rootOverride`: a blank callback value keeps the YAML `callback`. */
const overridesYaml = (environment: Environment, key: string) => {
  const value = environment[key];
  return value !== undefined && !(CALLBACK_ENVIRONMENT_KEYS.has(key) && value.trim() === '');
};

const parseJsonValue = (
  name: 'BOOTSTRAP_MARKETS' | 'LADDER_MARKETS' | 'ACCEPTED_LOSS_FACTOR',
  text: string,
) => {
  if (Buffer.byteLength(text, 'utf8') > MAX_CONFIGURATION_SOURCE_BYTES) {
    throw new ConfigValidationError(
      name,
      'too-large',
      `${name} exceeds the maximum supported size`,
    );
  }
  try {
    JSON.parse(text);
    const document = parseDocument(text, { intAsBigInt: true, uniqueKeys: true });
    if (document.errors.length > 0) throw new AggregateError(document.errors);
    rejectUnsafeYamlNodes(document);
    return document.toJS({ maxAliasCount: 0 }) as unknown;
  } catch {
    throw new ConfigValidationError(
      name,
      'malformed-json',
      name === 'ACCEPTED_LOSS_FACTOR'
        ? `${name} must be a JSON object with unique keys`
        : name === 'LADDER_MARKETS'
          ? `${name} must be a JSON array or object with unique object keys`
          : `${name} must be a JSON array with unique object keys`,
    );
  }
};

// oxlint-disable-next-line complexity
const readConfiguration = async (
  path: string,
  explicit: boolean,
  fileSystem: ConfigurationFileSystem,
) => {
  if (typeof constants.O_NOFOLLOW !== 'number') {
    throw new ConfigFileError(explicit ? 'unreadable-explicit' : 'unreadable-discovered');
  }

  let handle: ConfigurationFileHandle;
  try {
    handle = await fileSystem.open(
      path,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (explicit && code === 'ENOENT') throw new ConfigFileError('missing-explicit');
    if (!explicit && code === 'ENOENT') return undefined;
    throw new ConfigFileError(explicit ? 'unreadable-explicit' : 'unreadable-discovered');
  }

  let result: ReturnType<typeof parseYaml> | undefined;
  let operationError: unknown;
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) {
      throw new ConfigFileError(explicit ? 'unreadable-explicit' : 'unreadable-discovered');
    }
    if (metadata.size > MAX_CONFIGURATION_SOURCE_BYTES) {
      throw new ConfigFileError('too-large');
    }

    const buffer = Buffer.allocUnsafe(MAX_CONFIGURATION_SOURCE_BYTES + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const readResult = await handle.read(buffer, bytesRead, buffer.length - bytesRead, null);
      if (readResult.bytesRead === 0) break;
      bytesRead += readResult.bytesRead;
    }
    if (bytesRead > MAX_CONFIGURATION_SOURCE_BYTES) throw new ConfigFileError('too-large');
    result = parseYaml(buffer.subarray(0, bytesRead).toString('utf8'));
  } catch (error) {
    operationError = error;
  }

  try {
    await handle.close();
  } catch {
    throw new ConfigFileError(explicit ? 'unreadable-explicit' : 'unreadable-discovered');
  }

  if (operationError instanceof ConfigFileError) throw operationError;
  if (operationError !== undefined || result === undefined) {
    throw new ConfigFileError(explicit ? 'unreadable-explicit' : 'unreadable-discovered');
  }
  return result;
};

/**
 * Loads the optional YAML source and overlays every explicitly supplied supported environment value.
 * @param environment - Untrusted process environment values, which take precedence over YAML.
 * @param options - Optional explicit YAML path and invocation working directory.
 * @returns The merged unvalidated source and selected path for the shared typed configuration path.
 * @throws `ConfigFileError` for unsafe file paths, file access failures, oversized input, or YAML
 * parser failures; `ConfigValidationError` for oversized or malformed `BOOTSTRAP_MARKETS` JSON.
 * @remarks Opens each candidate once with nonblocking, no-follow semantics, validates and reads that
 * same handle, and falls back only when opening the higher-precedence candidate reports `ENOENT`.
 * Reads configuration only; it does not mutate the environment or configuration files.
 */
// oxlint-disable-next-line complexity
export const loadConfigurationSources = async (
  environment: Environment,
  options: ConfigurationLoadOptions = {},
): Promise<ConfigurationSource> => {
  const cwd = options.cwd ?? process.cwd();
  const fileSystem = options.fileSystem ?? nodeFileSystem;
  if (options.configPath && !['.yaml', '.yml'].includes(extname(options.configPath))) {
    throw new ConfigFileError('unsupported-extension');
  }
  const explicitPath = options.configPath
    ? isAbsolute(options.configPath)
      ? options.configPath
      : resolve(cwd, options.configPath)
    : undefined;
  let path = explicitPath;
  let document: ReturnType<typeof parseDocument> | undefined;
  if (explicitPath) {
    document = await readConfiguration(explicitPath, true, fileSystem);
  } else {
    for (const name of ['quoter-bot.yaml', 'quoter-bot.yml']) {
      const candidate = join(cwd, name);
      const discovered = await readConfiguration(candidate, false, fileSystem);
      if (discovered !== undefined) {
        path = candidate;
        document = discovered;
        break;
      }
    }
  }

  const raw = document
    ? yamlDocumentValue(document, {
        bootstrap: environment.BOOTSTRAP_MARKETS === undefined,
        ladder: environment.LADDER_MARKETS === undefined,
      })
    : {};
  rejectRetiredKeys(environment, raw);
  removeOverriddenYamlValues(raw, environment);
  const readOnly = options.readOnly === true;
  const source = yamlSource(raw, readOnly);

  for (const key of environmentKeys) {
    if (readOnly && !readOnlyIdentityKeys.has(key) && yamlEnvironmentPaths[key]?.[0] === 'identity')
      continue;
    if (
      overridesYaml(environment, key) &&
      (!signerEnvironmentKeys.has(key as SignerEnvironmentKey) ||
        hasSignerEnvironmentOverride(environment, key as SignerEnvironmentKey))
    )
      source.values[key] = environment[key];
  }
  if (
    typeof raw === 'object' &&
    raw !== null &&
    'callback' in raw &&
    [source.values.CALLBACK_ADDRESS, source.values.CALLBACK_BLUE_MARKET_ID].every(
      (value) => typeof value !== 'string' || value.trim() === '',
    )
  ) {
    throw new ConfigValidationError(
      'callback',
      'missing',
      'callback requires both address and blueMarketId',
    );
  }
  if (environment.BOOTSTRAP_MARKETS !== undefined) {
    source.bootstrap = parseJsonValue('BOOTSTRAP_MARKETS', environment.BOOTSTRAP_MARKETS);
  }
  if (environment.LADDER_MARKETS !== undefined) {
    source.ladder = parseJsonValue('LADDER_MARKETS', environment.LADDER_MARKETS);
  }
  for (const name of Object.keys(ROOT_SCALARS)) {
    const value = rootOverride(environment, name);
    if (value !== undefined) source.values[name] = value;
  }
  const acceptedLossFactor = acceptedLossFactorOverride(environment);
  if (acceptedLossFactor !== undefined) {
    source.acceptedLossFactor = parseJsonValue('ACCEPTED_LOSS_FACTOR', acceptedLossFactor);
  }
  return { ...source, path };
};

/**
 * Converts environment-only input into the shared source representation.
 * @param environment - Untrusted process environment values.
 * @param options - Runtime mode; read-only loading omits the private-key value entirely.
 * @returns An unvalidated source with no selected YAML path.
 * @throws `ConfigValidationError` when `BOOTSTRAP_MARKETS` is oversized or malformed JSON.
 * @remarks Performs no I/O and does not mutate the supplied environment. Read-only output never
 * retains `MAKER_PRIVATE_KEY`, even when the environment contains it.
 */
export const configurationFromEnvironment = (
  environment: Environment,
  options: Pick<ConfigurationLoadOptions, 'readOnly'> = {},
): ConfigurationSource => {
  rejectRetiredKeys(environment, undefined);
  const values: Record<string, unknown> = {};
  for (const key of environmentKeys) {
    if (
      options.readOnly &&
      !readOnlyIdentityKeys.has(key) &&
      yamlEnvironmentPaths[key]?.[0] === 'identity'
    )
      continue;
    if (
      environment[key] !== undefined &&
      (!signerEnvironmentKeys.has(key as SignerEnvironmentKey) ||
        hasSignerEnvironmentOverride(environment, key as SignerEnvironmentKey))
    )
      values[key] = environment[key];
  }
  for (const name of Object.keys(ROOT_SCALARS)) {
    const value = rootOverride(environment, name);
    if (value !== undefined) values[name] = value;
  }
  let bootstrap: unknown = [];
  if (environment.BOOTSTRAP_MARKETS !== undefined) {
    bootstrap = parseJsonValue('BOOTSTRAP_MARKETS', environment.BOOTSTRAP_MARKETS);
  }
  const ladder =
    environment.LADDER_MARKETS === undefined
      ? []
      : parseJsonValue('LADDER_MARKETS', environment.LADDER_MARKETS);
  return {
    values,
    bootstrap,
    ladder,
    ...(acceptedLossFactorOverride(environment) === undefined
      ? {}
      : {
          acceptedLossFactor: parseJsonValue(
            'ACCEPTED_LOSS_FACTOR',
            acceptedLossFactorOverride(environment)!,
          ),
        }),
  };
};
