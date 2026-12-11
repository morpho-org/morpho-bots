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
import { rpcFailureCode } from '@repo/kit';

import {
  CandidatesApiRefusedError,
  CandidatesApiResponseError,
  CandidatesApiUnavailableError,
  MarketParamsReadError,
} from './errors';

/** The classes that can stop the running graph; blue's own errors and signing failures are caught first. */
const FAILURE_CODES = [
  [BufferBoundError, 'buffer_bound'],
  [CycleBoundError, 'cycle_bound'],
  [LaneOverflowError, 'lane_overflow'],
  [NotDataError, 'not_data'],
  [PolicyReentryError, 'policy_reentry'],
  [ReentrantPushError, 'reentrant_push'],
  [RequestRefusedError, 'request_refused'],
  [WriteRefusedError, 'write_refused'],
  [EvidenceDefectError, 'evidence_defect'],
] as const;

type FailureCode = (typeof FAILURE_CODES)[number][1] | 'unknown';

/** A journaled failure's cause, by its error's class alone, so no error text reaches the journal. */
export const describeFailure = (error: unknown): FailureCode =>
  FAILURE_CODES.find(([type]) => error instanceof type)?.[1] ?? 'unknown';

const DISCOVERY_CODES = [
  [CandidatesApiRefusedError, 'api_refused'],
  [CandidatesApiResponseError, 'api_response_invalid'],
  [CandidatesApiUnavailableError, 'api_unavailable'],
  [MarketParamsReadError, 'market_params_unread'],
] as const;

/** A failed discovery's cause, by its error's class alone, so no error text reaches the log. */
export const discoveryFailureCode = (error: unknown) =>
  DISCOVERY_CODES.find(([type]) => error instanceof type)?.[1] ?? rpcFailureCode(error);
