import type { Address, Hex } from 'viem';

import { inspect } from 'node:util';

import type { Environment } from './config.utils';

import { ConfigValidationError } from '../errors';
import { privateKeyValue } from './config.utils';

/** Validated signer identity selected by the CLI runtime mode. */
export type SignerIdentity =
  | { readOnly: true; maker: Address }
  | { readOnly: false; maker: Address; method: 'private-key'; privateKey: Hex }
  | { readOnly: false; maker: Address; method: 'keystore'; path: string; password: string }
  | { readOnly: false; maker: Address; method: 'aws'; keyId: string; region: string };

const SIGNER_METHODS = ['private-key', 'keystore', 'aws'] as const;

type SignerMethod = (typeof SIGNER_METHODS)[number];

const SIGNER_METHOD_SELECTORS: Readonly<Record<SignerMethod, readonly string[]>> = {
  'private-key': ['MAKER_PRIVATE_KEY'],
  keystore: ['KEYSTORE_PATH'],
  aws: ['AWS_KMS_KEY_ID'],
};

const selectsMethod = (environment: Environment, method: SignerMethod) =>
  SIGNER_METHOD_SELECTORS[method].some((key) => environment[key]?.trim());

const hasForeignSignerSource = (environment: Environment, method: SignerMethod) =>
  SIGNER_METHODS.some(
    (candidate) =>
      candidate !== method &&
      (selectsMethod(environment, candidate) ||
        (candidate === 'keystore' && environment.KEYSTORE_INTERACTIVE?.trim() === 'true')),
  );

const protectedIdentity = <Identity extends Exclude<SignerIdentity, { readOnly: true }>>(
  identity: Identity,
) => {
  for (const secret of ['privateKey', 'password'] as const) {
    if (secret in identity) {
      Object.defineProperty(identity, secret, {
        value: identity[secret as keyof Identity],
        writable: false,
        enumerable: false,
        configurable: false,
      });
    }
  }
  return Object.defineProperties(identity, {
    toJSON: {
      value: () => ({ readOnly: false, maker: identity.maker, method: identity.method }),
    },
    [inspect.custom]: {
      value: () => `SignerIdentity ${inspect({ maker: identity.maker, method: identity.method })}`,
    },
  });
};

/**
 * Reads the signing method `KEY_STORAGE_METHOD` declares, without reading any key material.
 * @param environment - Merged configuration values after source precedence has been applied.
 * @returns The declared method, or `undefined` when `KEY_STORAGE_METHOD` is unset or blank.
 * @throws `ConfigValidationError` when the declared method is not private-key, keystore, or aws.
 * @remarks Read-only mode calls this alone, so it knows the method but never loads a signer.
 */
export const declaredSignerMethod = (environment: Environment): SignerMethod | undefined => {
  const declared = environment.KEY_STORAGE_METHOD?.trim();
  if (!declared) return undefined;
  if (!(SIGNER_METHODS as readonly string[]).includes(declared)) {
    throw new ConfigValidationError(
      'KEY_STORAGE_METHOD',
      'unsupported',
      'KEY_STORAGE_METHOD must be private-key, keystore, or aws',
    );
  }
  return declared as SignerMethod;
};

const required = (values: Environment, name: string) => {
  const value = values[name]?.trim();
  if (!value) throw new ConfigValidationError(name, 'missing', `Missing required env var: ${name}`);
  return value;
};

/**
 * Selects and validates one write-enabled signer identity.
 * @param environment - Merged signer configuration after source precedence has been applied.
 * @param maker - Checksummed maker address the selected credential must control.
 * @returns A serialization-protected private-key, keystore, or AWS KMS identity.
 * @throws `ConfigValidationError` when signer selection or required companion values are invalid.
 * @remarks This function performs no filesystem, network, prompt, or signing side effects. The
 * AWS mode calls KMS directly and derives the signer from the configured key.
 */
export const signerIdentity = (environment: Environment, maker: Address): SignerIdentity => {
  const declared = declaredSignerMethod(environment);
  const selected = SIGNER_METHODS.filter((candidate) => selectsMethod(environment, candidate));
  if (selected.length > 1 || (declared && selected.some((value) => value !== declared))) {
    throw new ConfigValidationError(
      'KEY_STORAGE_METHOD',
      'conflicting-sources',
      'Exactly one signer key storage method must be configured',
    );
  }
  const method = declared ?? selected[0];
  if (!method) {
    throw new ConfigValidationError(
      'MAKER_PRIVATE_KEY',
      'missing',
      'Missing required env var: MAKER_PRIVATE_KEY',
    );
  }
  if (hasForeignSignerSource(environment, method)) {
    throw new ConfigValidationError(
      'KEY_STORAGE_METHOD',
      'conflicting-sources',
      'Exactly one signer key storage method must be configured',
    );
  }
  if (method === 'private-key') {
    return protectedIdentity({
      readOnly: false,
      maker,
      method,
      privateKey: privateKeyValue(environment),
    });
  }
  if (method === 'keystore') {
    const password = environment.KEYSTORE_PASSWORD;
    const interactive = environment.KEYSTORE_INTERACTIVE?.trim();
    if (interactive !== undefined && interactive !== 'true' && interactive !== 'false') {
      throw new ConfigValidationError(
        'KEYSTORE_INTERACTIVE',
        'invalid-boolean',
        'KEYSTORE_INTERACTIVE must be true or false',
      );
    }
    if (
      (password !== undefined && password.length > 0 ? 1 : 0) + (interactive === 'true' ? 1 : 0) !==
      1
    ) {
      throw new ConfigValidationError(
        'KEYSTORE_PASSWORD',
        'password-mode',
        'Keystore signing requires exactly one of a password or interactive prompt',
      );
    }
    if (password === undefined || password.length === 0) {
      throw new ConfigValidationError(
        'KEYSTORE_PASSWORD',
        'interactive-unresolved',
        'Interactive keystore password was not provided',
      );
    }
    return protectedIdentity({
      readOnly: false,
      maker,
      method,
      path: required(environment, 'KEYSTORE_PATH'),
      password,
    });
  }
  return protectedIdentity({
    readOnly: false,
    maker,
    method,
    keyId: required(environment, 'AWS_KMS_KEY_ID'),
    region: required(environment, 'AWS_REGION'),
  });
};
