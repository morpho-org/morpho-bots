import {
  BaseError,
  HttpRequestError,
  LimitExceededRpcError,
  ResponseBodyTooLargeError,
  RpcError,
  RpcRequestError,
  TimeoutError,
  WebSocketRequestError,
} from 'viem';

const isThrottled = (error: unknown) =>
  error instanceof LimitExceededRpcError ||
  (error instanceof HttpRequestError && error.status === 429);

const isRpcFailure = (error: unknown) =>
  error instanceof HttpRequestError ||
  error instanceof ResponseBodyTooLargeError ||
  error instanceof RpcRequestError ||
  error instanceof WebSocketRequestError ||
  error instanceof RpcError;

/**
 * A fixed code for a failed RPC call, chosen by viem's error classes and never by text read from the
 * error, which whoever threw it controls. An error that throws while it is inspected is `unknown`.
 */
export const rpcFailureCode = (error: unknown) => {
  try {
    if (!(error instanceof BaseError)) return 'unknown';
    if (error.walk((cause) => cause instanceof TimeoutError)) return 'rpc_timeout';
    if (error.walk(isThrottled)) return 'rpc_throttled';
    return error.walk(isRpcFailure) ? 'rpc_failed' : 'unknown';
  } catch {
    return 'unknown';
  }
};
