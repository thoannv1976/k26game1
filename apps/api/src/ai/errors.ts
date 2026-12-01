import type { Usage } from './types.js';

/** Why an AI (or speech) call failed – stored with the usage log and shown to school admins. */
export type AiErrorCode = 'BILLING' | 'AUTH' | 'RATE_LIMIT' | 'NOT_FOUND' | 'BAD_REQUEST' | 'SERVER' | 'TIMEOUT' | 'BAD_OUTPUT' | 'REFUSED' | 'UNKNOWN';

export class AiTimeoutError extends Error {
  constructor(ms: number) {
    super(`Timed out after ${ms}ms`);
  }
}

/** The provider answered (and billed us) but the answer cannot be used. */
export class AiOutputError extends Error {
  constructor(
    message: string,
    readonly usage: Usage | undefined,
    readonly code: 'BAD_OUTPUT' | 'REFUSED' = 'BAD_OUTPUT',
  ) {
    super(message);
  }
}

/** gRPC status codes used by Speech-to-Text and Text-to-Speech. */
const GRPC: Record<number, AiErrorCode> = { 3: 'BAD_REQUEST', 4: 'TIMEOUT', 5: 'NOT_FOUND', 7: 'AUTH', 8: 'RATE_LIMIT', 13: 'SERVER', 14: 'SERVER', 16: 'AUTH' };

/** Only names the kind of failure: never returns provider text, which may contain request details. */
export function classifyAiError(e: unknown): AiErrorCode {
  if (e instanceof AiTimeoutError) return 'TIMEOUT';
  if (e instanceof AiOutputError) return e.code;
  const err = (e ?? {}) as { status?: unknown; code?: unknown; message?: unknown; name?: unknown };
  const message = typeof err.message === 'string' ? err.message : '';
  const status = typeof err.status === 'number' ? err.status : undefined;
  const grpc = status === undefined && typeof err.code === 'number' ? GRPC[err.code] : undefined;
  // Checked before the status: providers report unpaid balances as 400, 402, 403 or 429.
  const clientError = (status !== undefined && status < 500) || grpc !== undefined;
  if (status === 402 || (clientError && /billing account|outstanding balance|insufficient_quota|credit balance/i.test(message))) return 'BILLING';
  if (grpc) return grpc;
  if (status === 401 || status === 403) return 'AUTH';
  if (status === 404) return 'NOT_FOUND';
  if (status === 429) return 'RATE_LIMIT';
  if (status === 408) return 'TIMEOUT';
  if (status !== undefined && status >= 500) return 'SERVER';
  if (status !== undefined && status >= 400) return 'BAD_REQUEST';
  if (err.name === 'ZodError' || e instanceof SyntaxError) return 'BAD_OUTPUT';
  if (/connection error|fetch failed|ECONNRESET|ENOTFOUND/i.test(message)) return 'SERVER';
  return 'UNKNOWN';
}

/** Errors that will fail again the same way: retrying only adds delay (and sometimes cost). */
const PERMANENT: ReadonlySet<AiErrorCode> = new Set(['BILLING', 'AUTH', 'NOT_FOUND', 'BAD_REQUEST', 'REFUSED']);

export const isRetryable = (e: unknown): boolean => !PERMANENT.has(classifyAiError(e));

/** Text safe to log: short, and without anything that looks like an API key (providers echo part of it). */
export function safeErrorText(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.replace(/sk-[^\s"',}]+/g, 'sk-[hidden]').replace(/Bearer\s+\S+/gi, 'Bearer [hidden]').slice(0, 300);
}
