import { leaves } from '@repo/kit/testing';
import { describe, expect, test } from 'vitest';

import { createCliLogger } from '../../../src/infrastructure/cli/cli-logger.utils';

const capture = () => {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    output: {
      writeOut: (value: string) => void out.push(value),
      writeError: (value: string) => void err.push(value),
    },
  };
};

describe('createCliLogger', () => {
  test('writes human-readable results to stdout', () => {
    const { out, err, output } = capture();
    const logger = createCliLogger(output, { json: false, errorEvent: 'bot.error' });

    logger.result('ready');
    logger.result({ assets: 7n });

    expect(out).toEqual(['ready', '{\n  "assets": "7"\n}']);
    expect(err).toEqual([]);
  });

  test('writes each JSON error to stderr as one line carrying its message and optional details', () => {
    const { out, err, output } = capture();
    const logger = createCliLogger(output, { json: true, errorEvent: 'quoter-bot.error' });

    logger.error('setup failed', { checks: 9n });
    logger.error('usage');

    expect(out).toEqual([]);
    expect(err).toHaveLength(2);
    expect(err.some((line) => line.includes('\n'))).toBe(false);
    expect(leaves(JSON.parse(err[0]!))).toEqual(expect.arrayContaining(['setup failed', '9']));
    expect(leaves(JSON.parse(err[1]!))).toContain('usage');
  });

  test('writes human-readable errors with pretty-printed details', () => {
    const { err, output } = capture();
    const logger = createCliLogger(output, { json: false, errorEvent: 'bot.error' });

    logger.error('setup failed', { ready: false });
    logger.error('usage');

    expect(err).toEqual(['Error: setup failed\n{\n  "ready": false\n}', 'Error: usage']);
  });
});
