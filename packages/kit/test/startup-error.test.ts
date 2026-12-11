import { JournalOverflowError } from '@repo/engine';
import { describe, expect, it } from 'vitest';

import {
  ContractNotDeployedError,
  InvalidBatchSizeError,
  InvalidKernelSettingError,
  SignerAccountError,
} from '../src/errors';
import { startupErrorLine } from '../src/startup-error';

const SECRET = 'canary-credential-0123';
const URL = 'https://rpc.example/v2/abcdef';

/** A thrown value whose message, name and constructor name all carry a credential and a URL. */
const poisoned = () => {
  const name = `Leaky${URL}${SECRET}`;
  const Leaky = { [name]: class extends Error {} }[name];
  const error = new Leaky(`${URL} rejected ${SECRET}`);
  error.name = `${URL}${SECRET}`;
  return error;
};

class BotConfigError extends Error {}

describe('startupErrorLine', () => {
  it.each([
    ['anything else threw', poisoned(), 'startup_failed'],
    ['a non-error was thrown', `${URL} ${SECRET}`, 'startup_failed'],
    ['a bot code matches', new BotConfigError(`${URL} ${SECRET}`), 'invalid_config'],
    ['the batch size is invalid', new InvalidBatchSizeError(), 'invalid_config'],
    [
      'a contract is not deployed',
      new ContractNotDeployedError('EXECUTOOOR_ADDRESS', '0x01'),
      'contract_not_deployed',
    ],
    [
      'a kit setting is invalid',
      new InvalidKernelSettingError('KERNEL_X', 'is required'),
      'invalid_config',
    ],
    ['the journal failed', new JournalOverflowError(1), 'journal_failed'],
    ['the signer failed', new SignerAccountError('keystore-read'), 'signer_failed'],
  ])('names a fixed code and no error text when %s', (_, error, code) => {
    const line = startupErrorLine(error, [[BotConfigError, 'invalid_config']]);
    expect(JSON.parse(line).code).toBe(code);
    expect(line).not.toContain(SECRET);
    expect(line).not.toContain('rpc.example');
  });
});
