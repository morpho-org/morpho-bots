import { EvidenceDefectError } from '@repo/controller';
import {
  BufferBoundError,
  CycleBoundError,
  LaneOverflowError,
  NotDataError,
  PolicyReentryError,
  ReentrantPushError,
  RequestRefusedError,
  WriteRefusedError,
} from '@repo/engine';
import { LEAK_URL, poisoned, SECRET } from '@repo/kit/testing';
import { HttpRequestError, TimeoutError } from 'viem';
import { describe, expect, it } from 'vitest';

import {
  CandidatesApiRefusedError,
  CandidatesApiResponseError,
  CandidatesApiUnavailableError,
  MarketParamsReadError,
  QuoteTimeoutError,
} from '../src/errors';
import { describeFailure, discoveryFailureCode } from '../src/failure';

const LEAK = 'https://rpc.example/v2/sk_live_secret 0xabcdef';

describe('describing a journaled failure', () => {
  it.each([
    ['buffer_bound', new BufferBoundError(100, 'map', 'input')],
    ['cycle_bound', new CycleBoundError(100, 'node')],
    ['lane_overflow', new LaneOverflowError('lane', 4)],
    ['not_data', new NotDataError('value', LEAK)],
    ['policy_reentry', new PolicyReentryError('effect')],
    ['reentrant_push', new ReentrantPushError('node')],
    ['request_refused', new RequestRefusedError('effect', LEAK)],
    ['write_refused', new WriteRefusedError('node', LEAK)],
    ['evidence_defect', new EvidenceDefectError(LEAK)],
  ])('describes %s by its class alone', (code, error) => {
    expect(describeFailure(error)).toBe(code);
  });

  it('names anything else unknown, whatever its message, name or constructor carries', () => {
    const leaky = Object.assign(new Error(LEAK), {
      name: LEAK,
      constructor: { name: 'sk_live_secret' },
    });
    expect(describeFailure(leaky)).toBe('unknown');
    expect(describeFailure(Object.assign(new QuoteTimeoutError(), { message: LEAK }))).toBe(
      'unknown',
    );
    expect(describeFailure(LEAK)).toBe('unknown');
    expect(describeFailure(undefined)).toBe('unknown');
  });
});

describe('naming a failed discovery', () => {
  it.each([
    ['api_refused', poisoned(new CandidatesApiRefusedError(401))],
    ['api_response_invalid', poisoned(new CandidatesApiResponseError(SECRET))],
    [
      'api_unavailable',
      poisoned(
        new CandidatesApiUnavailableError({ cause: poisoned(new Error(`refused ${SECRET}`)) }),
      ),
    ],
    ['market_params_unread', poisoned(new MarketParamsReadError(1))],
    [
      'rpc_failed',
      poisoned(new HttpRequestError({ url: LEAK_URL, body: {}, details: SECRET, status: 500 })),
    ],
    ['rpc_timeout', poisoned(new TimeoutError({ body: {}, url: LEAK_URL }))],
    ['unknown', poisoned(new Error(SECRET))],
  ])('names %s by its class alone', (code, error) => {
    expect(discoveryFailureCode(error)).toBe(code);
  });
});
