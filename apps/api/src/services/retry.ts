import { AiTimeoutError, isRetryable } from '../ai/errors.js';
import { ApiError } from '../errors.js';

export interface RetryOptions {
  retries: number;
  timeoutMs: number;
  baseDelayMs?: number;
  /** Called for every failed attempt (attempt starts at 1). */
  onFailure?: (e: unknown, attempt: number, final: boolean) => void;
}

/** Runs fn with a timeout and a limited number of retries (exponential backoff). The signal fires on timeout. */
export async function withRetry<T>(fn: (signal: AbortSignal) => Promise<T>, opts: RetryOptions): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await withTimeout(fn, opts.timeoutMs);
    } catch (e) {
      // Business errors, unpaid balance, bad key, unknown model… fail the same way every time.
      const final = e instanceof ApiError || !isRetryable(e) || attempt >= opts.retries;
      opts.onFailure?.(e, attempt + 1, final);
      if (final) throw e;
      await new Promise((r) => setTimeout(r, (opts.baseDelayMs ?? 300) * 2 ** attempt));
    }
  }
}

/** Rejects after ms and aborts the call, so an abandoned request does not keep running (and billing). */
export function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const ctrl = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new AiTimeoutError(ms));
      ctrl.abort();
    }, ms);
  });
  return Promise.race([fn(ctrl.signal), timeout]).finally(() => clearTimeout(timer));
}
