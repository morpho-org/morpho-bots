import type { QuoteFailureReason } from './types';

import { InvalidProbeLadderError, QuoteError } from './errors';

/** The code a failed quote is logged and reported with: a {@link QuoteError}'s reason, else `api_error`. */
export const quoteFailureReason = (error: unknown): QuoteFailureReason =>
  error instanceof QuoteError ? error.reason : 'api_error';

/** The code a rejected `VenueSelector.refresh` is logged with. */
export const probeFailureCode = (error: unknown) =>
  error instanceof InvalidProbeLadderError ? 'invalid_probe_ladder' : 'refresh_failed';
