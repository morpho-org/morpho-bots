// Reasoning: https://youtu.be/Y6jT-IkV0VM?si=zfipnVevAg0g7wrP
// Source: https://gist.github.com/t3dotgg/a486c4ae66d32bf17c09c73609dacc5b

import type { Result } from '../types/index';

import { ensureError } from './error.utils';

// Main wrapper function
export function tryCatch<T, E extends Error = Error>(fn: () => T): Result<T, E>;
export function tryCatch<T, E extends Error = Error>(fn: Promise<T>): Promise<Result<T, E>>;
export function tryCatch<T, E extends Error = Error>(fn: Promise<T> | (() => T)) {
  const formatError = (e: unknown) => {
    const error = ensureError(e);
    return { data: null, error: error as E };
  };

  // Distinguish callbacks from thenables by callability, not Promise identity. Execa's
  // subprocess isn't a native Promise; `Promise.resolve` assimilates it without calling it.
  if (typeof fn === 'function') {
    try {
      return { data: fn(), error: null };
    } catch (e) {
      return formatError(e);
    }
  }

  return Promise.resolve(fn)
    .then((data) => ({ data, error: null }))
    .catch(formatError);
}
