import { describe, expect, it } from 'vitest';
import { DEFAULT_AI_CONFIG, listPrice, tokenCost } from '@ecs/shared';
import { classifyAiError, isRetryable } from '../../src/ai/errors.js';
import { estimateCost, priceFor } from '../../src/quota.js';
import { withRetry } from '../../src/services/retry.js';

const err = (status: number, message = 'x') => Object.assign(new Error(message), { status });
const UNPAID = 'There are issues with your billing account, please resolve / pay your outstanding balance for project: projects/1';

describe('AI price list', () => {
  it('uses the price in force on the day', () => {
    expect(listPrice('gemini-3.8-flash', '20261231')).toMatchObject({ input: 0.75, output: 3.75 });
    expect(listPrice('gemini-3.8-flash', '20270101')).toMatchObject({ input: 1.5, output: 7.5 });
    expect(listPrice('no-such-model', '20261130')).toBeUndefined();
  });
  it('prices cached and cache-write tokens separately and never below zero', () => {
    const price = { input: 1, output: 10, cacheRead: 0.1, cacheWrite: 1.25 };
    expect(tokenCost(price, { inputTokens: 1_000_000, cachedInputTokens: 400_000, cacheWriteTokens: 100_000, outputTokens: 100_000 })).toBeCloseTo(0.5 + 0.04 + 0.125 + 1, 6);
    expect(tokenCost(price, { inputTokens: 10, cachedInputTokens: 50, cacheWriteTokens: 50 })).toBeGreaterThan(0);
  });
  it('prices a call by its model and falls back to the school price for unknown models', () => {
    const base = { kind: 'converse' as const, uid: 'u', sessionId: null, courseId: null, inputTokens: 1_000_000, outputTokens: 0, ok: true };
    const pricing = { ...DEFAULT_AI_CONFIG.pricing, inputTokensPer1M: 0.3 };
    expect(estimateCost(pricing, { ...base, model: 'gemini-3-flash-preview' }, '20261130')).toBeCloseTo(0.5, 6);
    expect(estimateCost(pricing, { ...base, model: 'custom-model' }, '20261130')).toBeCloseTo(0.3, 6);
    expect(priceFor(pricing, undefined, '20261130').input).toBe(0.3);
  });
});

describe('AI error classification', () => {
  it('recognises an unpaid balance whatever the status code', () => {
    expect(classifyAiError(err(403, UNPAID))).toBe('BILLING');
    expect(classifyAiError(err(429, 'insufficient_quota'))).toBe('BILLING');
    expect(classifyAiError(err(400, 'Your credit balance is too low'))).toBe('BILLING');
    expect(classifyAiError(err(402))).toBe('BILLING');
  });
  it('maps the other failures', () => {
    expect([401, 403, 404, 429, 408, 400, 500, 529].map((s) => classifyAiError(err(s)))).toEqual(['AUTH', 'AUTH', 'NOT_FOUND', 'RATE_LIMIT', 'TIMEOUT', 'BAD_REQUEST', 'SERVER', 'SERVER']);
    expect(classifyAiError(new SyntaxError('bad json'))).toBe('BAD_OUTPUT');
    expect(classifyAiError(undefined)).toBe('UNKNOWN');
  });
  it('a server error that mentions billing is still retried', () => {
    expect(isRetryable(err(503, UNPAID))).toBe(true);
  });
});

describe('retry of AI calls', () => {
  it('does not retry an unpaid balance, but retries an overloaded service', async () => {
    let n = 0;
    await expect(withRetry(async () => { n++; throw err(403, UNPAID); }, { retries: 2, timeoutMs: 100, baseDelayMs: 1 })).rejects.toThrow(/outstanding balance/);
    expect(n).toBe(1);
    n = 0;
    await expect(withRetry(async () => { n++; throw err(503); }, { retries: 2, timeoutMs: 100, baseDelayMs: 1 })).rejects.toThrow();
    expect(n).toBe(3);
  });
  it('reports a timeout as TIMEOUT', async () => {
    const e = await withRetry(() => new Promise((r) => setTimeout(r, 200)), { retries: 0, timeoutMs: 20 }).catch((x: unknown) => x);
    expect(classifyAiError(e)).toBe('TIMEOUT');
  });
});
