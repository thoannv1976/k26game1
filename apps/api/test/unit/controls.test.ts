import { describe, expect, it } from 'vitest';
import {
  AiConfigSchema,
  DEFAULT_AI_CONFIG,
  DEFAULT_CONTROLS,
  DEFAULT_QUOTAS,
  PlatformControlsSchema,
  allowedModelIds,
  blockedChoices,
  defaultModel,
  fitAiConfig,
  fitQuotas,
  isAllowed,
  spendingLimit,
  type PlatformControls,
  type TenantDoc,
} from '@ecs/shared';
import { assertBudget } from '../../src/quota.js';

const c = (over: Partial<PlatformControls> = {}): PlatformControls => ({ ...DEFAULT_CONTROLS, ...over });
const q = (over: Partial<typeof DEFAULT_QUOTAS> = {}) => ({ ...DEFAULT_QUOTAS, ...over });

describe('spending limit', () => {
  it('is the lower of the owner limit and a blocking school budget', () => {
    expect(spendingLimit(q({ monthlyBudgetUsd: 20 }), c({ monthlyCapUsd: 50 }))).toBe(20);
    expect(spendingLimit(q({ monthlyBudgetUsd: 80 }), c({ monthlyCapUsd: 50 }))).toBe(50);
  });

  it('cannot be lifted by "warn only" or by removing the school budget', () => {
    expect(spendingLimit(q({ monthlyBudgetUsd: 20, onBudgetExceeded: 'warn_only' }), c({ monthlyCapUsd: 50 }))).toBe(50);
    expect(spendingLimit(q({ monthlyBudgetUsd: 0 }), c({ monthlyCapUsd: 50 }))).toBe(50);
  });

  it('stops exactly at the limit; a limit of 0 stops everything', () => {
    const t = (cap: number) => ({ quotas: q({ monthlyBudgetUsd: 0 }), controls: c({ monthlyCapUsd: cap }) }) as TenantDoc;
    expect(() => assertBudget(t(50), 49.99)).not.toThrow();
    expect(() => assertBudget(t(50), 50)).toThrow(/budget/);
    expect(() => assertBudget(t(0), 0)).toThrow(/budget/);
  });

  it('treats a stored budget above the limit as the limit', () => {
    expect(fitQuotas(q({ monthlyBudgetUsd: 100_000 }), c({ monthlyCapUsd: 50 })).monthlyBudgetUsd).toBe(50);
    expect(fitQuotas(q({ monthlyBudgetUsd: 0 }), c()).monthlyBudgetUsd).toBe(0);
  });
});

describe('allowed AIs', () => {
  it('allows Google only by default, and never a model without a list price', () => {
    expect(isAllowed(c(), { provider: 'vertex', model: 'gemini-3-flash-preview' })).toBe(true);
    expect(isAllowed(c(), { provider: 'openai', model: 'gpt-6-luna' })).toBe(false);
    expect(isAllowed(c(), { provider: 'vertex', model: 'gemini-ultra-unknown' })).toBe(false);
    expect(isAllowed(c(), { provider: 'vertex', model: 'gemini-2.5-flash' })).toBe(false); // retired
    expect(isAllowed(c({ allowedProviders: ['vertex', 'openai'] }), { provider: 'openai', model: 'claude-opus-5-5' })).toBe(false);
  });

  it('can be narrowed to single models', () => {
    const only = c({ allowedProviders: ['vertex', 'openai'], allowedModels: ['gemini-3.5-flash-lite', 'gpt-6-luna'] });
    expect(allowedModelIds(only)).toEqual(['gemini-3.5-flash-lite', 'gpt-6-luna']);
    expect(defaultModel(only)).toBe('gemini-3.5-flash-lite');
    // A listed model counts only while its provider is allowed.
    expect(allowedModelIds({ ...only, allowedProviders: ['vertex'] })).toEqual(['gemini-3.5-flash-lite']);
  });

  it('replaces choices that are not allowed and drops their fallbacks', () => {
    const school = { ...DEFAULT_AI_CONFIG, enabledProviders: ['openai', 'anthropic'] as ('openai' | 'anthropic')[], provider: 'anthropic' as const, model: 'claude-opus-5-5', fallback: { provider: 'openai' as const, model: 'gpt-6-luna' } };
    const fit = fitAiConfig(school, c());
    expect(fit).toMatchObject({ provider: 'vertex', model: 'gemini-3-flash-preview', fallback: null, enabledProviders: ['vertex'] });
    expect(AiConfigSchema.safeParse(fit).success).toBe(true); // can be saved again as it is
    expect(blockedChoices(school, c()).map((x) => x.model)).toEqual(['claude-opus-5-5', 'gpt-6-luna']);
    expect(fitAiConfig(school, c({ allowedProviders: ['vertex', 'openai', 'anthropic'] }))).toMatchObject({ model: 'claude-opus-5-5', fallback: { model: 'gpt-6-luna' } });
  });

  it('takes prices from the owner, not from the school settings', () => {
    const school = { ...DEFAULT_AI_CONFIG, pricing: { inputTokensPer1M: 0, outputTokensPer1M: 0, sttPerMinute: 0, ttsPer1MChars: 0 }, modelPrices: { 'gemini-3-flash-preview': { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } };
    expect(fitAiConfig(school, c())).toMatchObject({ pricing: DEFAULT_AI_CONFIG.pricing, modelPrices: {} });
  });
});

describe('limits schema', () => {
  const bad = (over: object) => PlatformControlsSchema.safeParse({ ...DEFAULT_CONTROLS, ...over }).success;
  it('accepts the defaults', () => expect(bad({})).toBe(true));
  it('refuses zero prices, no Google, unknown or only foreign models', () => {
    expect(bad({ pricing: { ...DEFAULT_CONTROLS.pricing, ttsPer1MChars: 0 } })).toBe(false);
    expect(bad({ modelPrices: { 'gpt-6-luna': { input: 0, output: 1, cacheRead: 1, cacheWrite: 1 } } })).toBe(false);
    expect(bad({ modelPrices: { 'no-such-model': { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } } })).toBe(false);
    expect(bad({ allowedProviders: ['openai'] })).toBe(false);
    expect(bad({ allowedModels: ['gpt-6-luna'] })).toBe(false);
    expect(bad({ allowedModels: ['gemini-2.5-flash'] })).toBe(false);
    expect(bad({ monthlyCapUsd: -1 })).toBe(false);
  });
});
