import { SignerAccountError } from '@repo/kit';
import { describe, expect, test, vi } from 'vitest';

import { isShippableRecord } from '../../../src/application/monitoring/monitoring-event';
import { ConfigService } from '../../../src/config/config.service';
import {
  StartupCleanupFailedError,
  ConfigValidationError,
  ConfigFileError,
  ProviderReadError,
  ProviderResponseError,
} from '../../../src/errors';
import { runQuoterBotEntrypoint } from '../../../src/infrastructure/cli/quoter-bot-entrypoint';
import { executeProviderRead } from '../../../src/infrastructure/provider/provider-read.utils';

describe('runQuoterBotEntrypoint observability', () => {
  test('ships only allowlisted monitoring records, not every named one', async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const record = vi.fn((_value: unknown) => undefined);
    const cycle = { event: 'cycle.completed', workflow: 'ladder', status: 'resting' };
    const unlisted = { event: 'readonly.make', request: { nested: true } };
    const result = { status: 'stopped', cycles: 1 };

    const exitCode = await runQuoterBotEntrypoint(
      {
        run: async (_argv, runtime) => {
          await runtime?.writeEvent?.(cycle);
          await runtime?.writeEvent?.(unlisted);
          return result;
        },
      },
      ['ladder', '--monitor'],
      {
        output: {
          writeOut: (value) => stdout.push(value),
          writeError: (value) => stderr.push(value),
        },
        runtime: {},
        observability: { record, unexpected: vi.fn(() => undefined) },
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout.map((value) => JSON.parse(value))).toEqual([cycle, unlisted, result]);
    expect(stderr).toEqual([]);
    expect(record.mock.calls.map((call) => call[0])).toEqual([cycle]);
    expect(
      record.mock.calls.every((call) => typeof (call[0] as { event?: unknown }).event === 'string'),
    ).toBe(true);
  });

  test('observes unknown failures by name without leaking their message', async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const unexpected = vi.fn((_error: unknown, _origin: 'entrypoint') => undefined);
    const error = new Error('raw provider payload with api credential');
    error.name = 'ProviderFailureError';

    const exitCode = await runQuoterBotEntrypoint(
      { run: async () => Promise.reject(error) },
      ['start'],
      {
        output: {
          writeOut: (value) => stdout.push(value),
          writeError: (value) => stderr.push(value),
        },
        runtime: {},
        observability: { record: vi.fn(() => undefined), unexpected },
      },
    );

    expect(exitCode).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr).toEqual(['Error: UnknownError']);
    expect(unexpected).toHaveBeenCalledWith(error, 'entrypoint');
    expect(stderr.join('')).not.toContain('raw provider');
    expect(stderr.join('')).not.toContain('credential');
  });

  test('names the failed provider read without leaking the rejected value', async () => {
    const stderr: string[] = [];
    const error = await executeProviderRead('rpc', 'market-collaterals', () =>
      Promise.reject(new Error('https://rpc.example/key-secret responded {"body":"payload"}')),
    ).catch((caught: unknown) => caught);

    const exitCode = await runQuoterBotEntrypoint(
      { run: async () => Promise.reject(error) },
      ['start'],
      {
        output: { writeOut: () => undefined, writeError: (value) => stderr.push(value) },
        runtime: {},
        observability: { record: vi.fn(() => undefined), unexpected: vi.fn(() => undefined) },
      },
    );

    expect(error).toBeInstanceOf(ProviderReadError);
    expect(exitCode).toBe(1);
    expect(stderr).toEqual(['Error: Provider read failed: market-collaterals']);
  });

  test('names the operation of a malformed provider response', async () => {
    const stderr: string[] = [];
    const error = new ProviderResponseError(
      'rpc',
      'callback-market-params',
      'Morpho Blue returned the params of another market',
    );

    const exitCode = await runQuoterBotEntrypoint(
      { run: async () => Promise.reject(error) },
      ['start'],
      {
        output: { writeOut: () => undefined, writeError: (value) => stderr.push(value) },
        runtime: {},
        observability: { record: vi.fn(() => undefined), unexpected: vi.fn(() => undefined) },
      },
    );

    expect(exitCode).toBe(1);
    expect(stderr).toEqual([
      'Error: Morpho Blue returned the params of another market: callback-market-params',
    ]);
  });

  test('surfaces sanitized signer-account failures without reporting them as unexpected', async () => {
    const stderr: string[] = [];
    const record = vi.fn((_value: unknown) => undefined);
    const unexpected = vi.fn((_error: unknown, _origin: 'entrypoint') => undefined);
    const error = new SignerAccountError('keystore-decrypt');

    const exitCode = await runQuoterBotEntrypoint(
      { run: async () => Promise.reject(error) },
      ['setup-check'],
      {
        output: { writeOut: () => undefined, writeError: (value) => stderr.push(value) },
        runtime: {},
        observability: { record, unexpected },
      },
    );

    expect(exitCode).toBe(1);
    expect(stderr).toEqual(['Error: Signer account keystore-decrypt failed']);
    expect(record.mock.calls).toEqual([
      [{ event: 'bot.failed', reason: 'signer-account', errorName: 'SignerAccountError' }],
    ]);
    expect(unexpected).toHaveBeenCalledTimes(0);
  });

  test('ships a failed startup cleanup and warns that offers may still be live', async () => {
    const stderr: string[] = [];
    const record = vi.fn((_value: unknown) => undefined);
    const unexpected = vi.fn((_error: unknown, _origin: 'entrypoint') => undefined);
    const error = new StartupCleanupFailedError({
      reason: 'startup-cleanup-failed',
      errorName: 'SetupFailedError',
      ladder: { status: 'failed', errorName: 'KernelStopError' },
      bootstrap: { status: 'succeeded', transactions: [] },
    });

    const exitCode = await runQuoterBotEntrypoint(
      { run: async () => Promise.reject(error) },
      ['start'],
      {
        output: { writeOut: () => undefined, writeError: (value) => stderr.push(value) },
        runtime: {},
        observability: { record, unexpected },
      },
    );

    expect(exitCode).toBe(1);
    expect(stderr.join('')).toContain('Startup failed and owned offers may still be live');
    expect(record.mock.calls).toEqual([
      [
        {
          event: 'bot.failed',
          reason: 'startup-cleanup-failed',
          errorName: 'StartupCleanupFailedError',
        },
      ],
    ]);
    expect(unexpected).toHaveBeenCalledTimes(0);
  });

  test('suppresses report payloads from errors outside the audited allowlist', async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const unexpected = vi.fn((_error: unknown, _origin: 'entrypoint') => undefined);
    const error = Object.assign(new Error('raw provider payload'), {
      report: { secret: 'hostile provider response body' },
    });
    error.name = 'ProviderFailureError';

    const exitCode = await runQuoterBotEntrypoint(
      { run: async () => Promise.reject(error) },
      ['start'],
      {
        output: {
          writeOut: (value) => stdout.push(value),
          writeError: (value) => stderr.push(value),
        },
        runtime: {},
        observability: { record: vi.fn(() => undefined), unexpected },
      },
    );

    expect(exitCode).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr).toEqual(['Error: UnknownError']);
    expect(unexpected).toHaveBeenCalledWith(error, 'entrypoint');
    expect(stderr.join('')).not.toContain('hostile provider');
  });

  test('preserves audited configuration diagnostics while still classifying the failure', async () => {
    const stderr: string[] = [];
    const unexpected = vi.fn((_error: unknown, _origin: 'entrypoint') => undefined);

    const exitCode = await runQuoterBotEntrypoint(
      { run: async () => Promise.reject(new ConfigFileError('malformed')) },
      ['start'],
      {
        output: { writeOut: () => undefined, writeError: (value) => stderr.push(value) },
        runtime: {},
        observability: { record: vi.fn(() => undefined), unexpected },
      },
    );

    expect(exitCode).toBe(1);
    expect(stderr).toEqual(['Error: Configuration file contains malformed YAML']);
    expect(unexpected).toHaveBeenCalledTimes(1);
  });

  test.each([
    {
      errorName: ConfigValidationError.name,
      environment: { CHAIN_ID: '8453', RPC_URL: 'wss://secret.example/private' },
      expectedError: {
        name: ConfigValidationError.name,
        field: 'RPC_URL',
        reason: 'invalid-url',
      },
      message: 'RPC_URL must use an HTTP or HTTPS URL',
      secrets: ['secret.example', '/private'],
    },
    {
      errorName: 'NamedRpcSourceConfigError',
      environment: {
        CHAIN_ID: '8453',
        RPC_PROVIDERS: 'alchemy,erpc',
        ALCHEMY_API_KEY: 'alchemy-key',
        ERPC_BASE_URL: 'not-a-url-with-secret',
        ERPC_POOL: 'realtime',
        ERPC_SECRET: 'erpc-secret',
      },
      expectedError: {
        name: 'NamedRpcSourceConfigError',
        setting: 'ERPC_BASE_URL',
      },
      message: 'ERPC_BASE_URL must be an absolute HTTPS URL',
      secrets: ['alchemy-key', 'not-a-url-with-secret', 'erpc-secret'],
    },
  ])(
    'records a sanitized $errorName configuration failure without crash reporting',
    async ({ errorName, environment, expectedError, message, secrets }) => {
      const stderr: string[] = [];
      const record = vi.fn((_value: unknown) => undefined);
      const unexpected = vi.fn((_error: unknown, _origin: 'entrypoint') => undefined);
      let error: unknown;
      try {
        ConfigService.from(environment);
      } catch (caught) {
        error = caught;
      }

      const exitCode = await runQuoterBotEntrypoint(
        { run: async () => Promise.reject(error) },
        ['setup-check'],
        {
          output: { writeOut: () => undefined, writeError: (value) => stderr.push(value) },
          observability: { record, unexpected },
        },
      );

      expect(error).toMatchObject(expectedError);
      expect(error).not.toHaveProperty('cause');
      expect(exitCode).toBe(1);
      expect(stderr).toEqual([`Error: ${message}`]);
      expect(record).toHaveBeenCalledWith({
        event: 'bot.failed',
        reason: 'configuration',
        errorName,
      });
      expect(isShippableRecord(record.mock.calls[0]?.[0])).toBe(true);
      const reported = `${stderr.join('')} ${JSON.stringify(record.mock.calls)}`;
      for (const secret of secrets) expect(reported).not.toContain(secret);
      expect(unexpected).not.toHaveBeenCalled();
    },
  );
});
