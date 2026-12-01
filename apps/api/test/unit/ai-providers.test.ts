import { describe, expect, it, vi } from 'vitest';
import { AiConfigSchema, BUILTIN_MISSIONS, DEFAULT_AI_CONFIG, DEFAULT_QUOTAS, initialState, type AiConfig, type TenantDoc } from '@ecs/shared';
import { AnthropicProvider } from '../../src/ai/anthropic.js';
import { AiOutputError, AiTimeoutError, classifyAiError, isRetryable, safeErrorText } from '../../src/ai/errors.js';
import { OpenAiProvider } from '../../src/ai/openai.js';
import { ASSESS_JSON_SCHEMA, TURN_JSON_SCHEMA, parseAssessment } from '../../src/ai/output.js';
import { CircuitBreaker, aiTargets, callAi } from '../../src/ai/router.js';
import type { AiProvider } from '../../src/ai/types.js';
import { loadConfig } from '../../src/config.js';
import { createDeps, type Deps } from '../../src/deps.js';
import type { UsageRecord } from '../../src/quota.js';
import { withLiveModels } from '../../src/tenants.js';
import { recalculated } from '../../src/services/usageReport.js';

const recorded = vi.hoisted(() => [] as unknown[]);
vi.mock('../../src/quota.js', async (orig) => ({ ...(await orig<typeof import('../../src/quota.js')>()), recordUsage: async (_d: unknown, _t: unknown, u: unknown) => void recorded.push(u) }));
const logs = () => recorded.splice(0) as UsageRecord[];

const mission = BUILTIN_MISSIONS[0]!;
const converseInput = { mission, state: initialState(), level: mission.level, history: [], studentText: 'Hello, I would like to check in.', model: 'm', temperature: 0.7, maxOutputTokens: 1024 };
const TURN = { npcReply: 'Hello!', objectivesEvidence: [], needsClarification: false, offTopic: false, inappropriate: false };
const httpError = (status: number, message = 'x') => Object.assign(new Error(message), { status });

describe('strict JSON schemas', () => {
  it('require every property and allow no extra one (OpenAI strict mode)', () => {
    const walk = (s: any) => {
      if (s.type === 'object') {
        expect(s.additionalProperties).toBe(false);
        expect([...s.required].sort()).toEqual(Object.keys(s.properties).sort());
        Object.values(s.properties).forEach(walk);
      }
      if (s.type === 'array') walk(s.items);
    };
    walk(TURN_JSON_SCHEMA);
    walk(ASSESS_JSON_SCHEMA);
  });
});

describe('grading answer', () => {
  const c = { score: 10, comment: '', evidenceTurns: [] };
  const fix = (original: string, corrected: string) => ({ original, corrected, explanation: 'x' });
  const read = (grammarCorrections: unknown) =>
    parseAssessment(JSON.stringify({ comprehension: c, grammar: c, vocabulary: c, strengths: [], improvements: [], grammarCorrections, vocabularyToReview: [], listeningTips: [], nextPractice: [] }), { inputTokens: 1, outputTokens: 1 }).grammarCorrections;

  it('drops corrections that change nothing, before counting the limit', () => {
    const real = fix('He go home.', 'He goes home.');
    const same = fix('How much is it?', '  How much  is it? ');
    expect(read([same, fix('I’m fine.', "I'm fine."), real])).toEqual([real]);
    expect(read([...Array(9).fill(same), real])).toEqual([real]);
    // Case and punctuation can be a real correction.
    expect(read([fix('i am Ha', 'I am Ha'), fix('Yes I do', 'Yes, I do')])).toHaveLength(2);
    expect(read(undefined)).toEqual([]);
  });

  it('still refuses malformed corrections', () => {
    for (const bad of [[null], ['x'], [{ original: 1, corrected: 1 }]]) expect(() => read(bad)).toThrow(AiOutputError);
  });
});

describe('OpenAI provider', () => {
  const make = (res: object) => {
    const create = vi.fn(async (..._a: any[]) => ({ status: 'completed', output: [], output_text: JSON.stringify(TURN), usage: { input_tokens: 100, output_tokens: 20, input_tokens_details: { cached_tokens: 40, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 5 } }, ...res }));
    return { create, ai: new OpenAiProvider('sk-test', { responses: { create } } as never) };
  };
  it('does not store the conversation, asks for strict JSON and reads the token counts', async () => {
    const { ai, create } = make({});
    const r = await ai.converse({ ...converseInput, model: 'gpt-6-luna' });
    expect(r.output.npcReply).toBe('Hello!');
    expect(r.usage).toMatchObject({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 40, reasoningTokens: 5 });
    expect(create.mock.calls[0]![0]).toMatchObject({ model: 'gpt-6-luna', store: false, text: { format: { type: 'json_schema', strict: true } } });
    expect(create.mock.calls[0]![0]).not.toHaveProperty('temperature');
  });
  it('reports refusals, cut answers and bad JSON, keeping the billed tokens', async () => {
    const refusal = await make({ output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] }).ai.converse(converseInput).catch((e: unknown) => e);
    const cut = await make({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }).ai.converse(converseInput).catch((e: unknown) => e);
    const bad = await make({ output_text: '{"npcReply":' }).ai.converse(converseInput).catch((e: unknown) => e);
    expect([refusal, cut, bad].map(classifyAiError)).toEqual(['REFUSED', 'BAD_OUTPUT', 'BAD_OUTPUT']);
    for (const e of [refusal, cut, bad]) expect((e as AiOutputError).usage?.inputTokens).toBe(100);
  });
});

describe('Claude provider', () => {
  const usage = { input_tokens: 60, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 10, iterations: null, output_tokens_details: null };
  const make = (res: object) => {
    const create = vi.fn(async (..._a: any[]) => ({ model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(TURN) }], usage, ...res }));
    return { create, ai: new AnthropicProvider('sk-ant-test', { beta: { messages: { create } } } as never) };
  };
  it('counts cached tokens in the total and never sends a temperature', async () => {
    const { ai, create } = make({});
    const r = await ai.converse({ ...converseInput, model: 'claude-opus-5-5' });
    expect(r.output.npcReply).toBe('Hello!');
    expect(r.usage).toMatchObject({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 30, cacheWriteTokens: 10 });
    const p = create.mock.calls[0]![0];
    expect(p).not.toHaveProperty('temperature');
    expect(p).toMatchObject({ fallbacks: 'default', output_config: { effort: 'low', format: { type: 'json_schema' } } });
    expect(p.max_tokens).toBeGreaterThanOrEqual(2048);
  });
  it('does not ask for a server-side fallback on Haiku', async () => {
    const { ai, create } = make({ model: 'claude-haiku-5-5' });
    await ai.converse({ ...converseInput, model: 'claude-haiku-5-5' });
    expect(create.mock.calls[0]![0]).not.toHaveProperty('fallbacks');
  });
  it('bills each model of a server-side fallback separately', async () => {
    const it_ = (type: string, model: string, input: number, output: number) => ({ type, model, input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
    const { ai } = make({ model: 'claude-sonnet-5-5', usage: { ...usage, iterations: [it_('message', 'claude-opus-5-5', 100, 2), it_('fallback_message', 'claude-sonnet-5-5', 100, 20)] } });
    const r = await ai.converse({ ...converseInput, model: 'claude-opus-5-5' });
    expect(r.servedModel).toBe('claude-sonnet-5-5');
    expect(r.usage.parts?.map((p) => [p.model, p.outputTokens])).toEqual([['claude-opus-5-5', 2], ['claude-sonnet-5-5', 20]]);
    expect(r.usage).toMatchObject({ inputTokens: 200, outputTokens: 22 });
  });
  it('reports a refusal', async () => {
    const e = await make({ stop_reason: 'refusal', content: [] }).ai.converse(converseInput).catch((x: unknown) => x);
    expect(classifyAiError(e)).toBe('REFUSED');
    expect(isRetryable(e)).toBe(false);
  });
});

describe('AI routing', () => {
  const choice = { provider: 'openai', model: 'gpt-6-luna' } as const;
  const tenantWith = (ai: Partial<AiConfig>): TenantDoc => ({ id: 't', name: 'T', allowedEmailDomains: [], quotas: DEFAULT_QUOTAS, aiConfig: { ...DEFAULT_AI_CONFIG, ...ai }, active: true, createdAt: '' });
  const withFallback = tenantWith({ enabledProviders: ['vertex', 'openai'], fallback: choice });
  const ai = (name: string): AiProvider => ({ name }) as AiProvider;
  let clock = 0;
  const makeDeps = (extra: Deps['extraAi'] = { openai: ai('openai') }, retries = 2) =>
    ({ config: { aiMaxRetries: retries }, ai: ai('vertex'), extraAi: extra, breaker: new CircuitBreaker(() => clock) }) as unknown as Deps;
  const meta = { kind: 'converse', uid: 'u', sessionId: 's', courseId: null } as const;
  const usage = { inputTokens: 10, outputTokens: 2 };
  /** Runs one call where each provider either answers or throws. */
  const run = (deps: Deps, tenant: TenantDoc, behaviour: Record<string, unknown>, calls: string[] = [], timeoutMs = 1000) =>
    callAi(deps, tenant, meta, timeoutMs, async (p) => {
      calls.push(p.name);
      const b = behaviour[p.name];
      if (b instanceof Promise) await b;
      else if (b) throw b;
      return { output: p.name, usage };
    });

  it('uses the fallback on billing, overload, timeout and bad JSON – with one attempt on the main AI', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failures: [unknown, string][] = [
      [httpError(403, 'resolve / pay your outstanding balance'), 'BILLING'],
      [httpError(429), 'RATE_LIMIT'],
      [httpError(503), 'SERVER'],
      [new AiOutputError('bad', { inputTokens: 7, outputTokens: 1 }), 'BAD_OUTPUT'],
      [new Promise(() => undefined), 'TIMEOUT'],
    ];
    for (const [failure, code] of failures) {
      logs();
      const calls: string[] = [];
      const r = await run(makeDeps(), withFallback, { vertex: failure }, calls, 30);
      expect(r).toMatchObject({ output: 'openai', provider: 'openai', model: 'gpt-6-luna', fallback: true });
      expect(calls).toEqual(['vertex', 'openai']);
      const l = logs();
      expect(l).toHaveLength(2);
      expect(l[0]).toMatchObject({ provider: 'vertex', model: 'gemini-3-flash-preview', ok: false, errorCode: code, gaveUp: false, attempt: 1 });
      if (code === 'BAD_OUTPUT') expect(l[0]).toMatchObject({ inputTokens: 7 }); // billed, so counted
      expect(l[1]).toMatchObject({ provider: 'openai', ok: true, fallback: true, inputTokens: 10 });
    }
  });

  it('logs every attempt and marks the last one when all AIs fail', async () => {
    logs();
    const calls: string[] = [];
    await expect(run(makeDeps(undefined, 1), tenantWith({}), { vertex: httpError(503) }, calls)).rejects.toThrow();
    expect(calls).toEqual(['vertex', 'vertex']);
    expect(logs().map((l) => [l.attempt, l.gaveUp, l.errorCode])).toEqual([[1, false, 'SERVER'], [2, true, 'SERVER']]);
  });

  it('opens the circuit after 3 failures and tries the main AI again after 5 minutes', async () => {
    const deps = makeDeps();
    clock = 1_000_000;
    for (let i = 0; i < 3; i++) await run(deps, withFallback, { vertex: httpError(503) });
    let calls: string[] = [];
    const r = await run(deps, withFallback, {}, calls);
    expect(calls).toEqual(['openai']);
    expect(r.fallback).toBe(true);
    clock += 5 * 60_000 + 1;
    calls = [];
    await run(deps, withFallback, {}, calls);
    expect(calls).toEqual(['vertex']);
  });

  it('bad answers do not open the circuit', () => {
    const b = new CircuitBreaker(() => 0);
    for (let i = 0; i < 5; i++) b.failure('vertex', 'BAD_OUTPUT');
    expect(b.isOpen('vertex')).toBe(false);
  });

  it('with no fallback, keeps calling the main AI even when the circuit is open', async () => {
    const deps = makeDeps({}, 0);
    for (let i = 0; i < 3; i++) await run(deps, tenantWith({}), { vertex: httpError(503) }).catch(() => undefined);
    expect((await run(deps, tenantWith({}), {})).provider).toBe('vertex');
  });

  it('never calls a provider that is not enabled or has no key', () => {
    const deps = makeDeps({});
    expect(aiTargets(deps, withFallback, 'converse').map((t) => t.provider)).toEqual(['vertex']);
    const notEnabled = { ...withFallback, aiConfig: { ...withFallback.aiConfig, enabledProviders: ['vertex' as const] } };
    expect(aiTargets(makeDeps(), notEnabled, 'converse').map((t) => t.provider)).toEqual(['vertex']);
  });

  it('a removed key leaves the game on Gemini, but never changes who grades', () => {
    const t = tenantWith({ enabledProviders: ['openai'], provider: 'openai', model: 'gpt-6-luna', assessmentProvider: 'openai', assessmentModel: 'gpt-6-luna' });
    expect(aiTargets(makeDeps({}), t, 'converse')).toEqual([{ provider: 'vertex', model: 'gemini-3-flash-preview' }]);
    expect(aiTargets(makeDeps({}), t, 'assess')).toEqual([]);
  });

  it('grading has no fallback unless the school sets one', () => {
    expect(aiTargets(makeDeps(), withFallback, 'assess')).toHaveLength(1);
    expect(aiTargets(makeDeps(), tenantWith({ enabledProviders: ['vertex', 'openai'], assessmentFallback: choice }), 'assess')).toHaveLength(2);
  });

  it('writes one log per billed model after a server-side fallback', async () => {
    logs();
    const t = tenantWith({ enabledProviders: ['anthropic'], provider: 'anthropic', model: 'claude-opus-5-5' });
    const parts = [{ model: 'claude-opus-5-5', inputTokens: 10, outputTokens: 1 }, { model: 'claude-sonnet-5-5', inputTokens: 10, outputTokens: 5 }];
    const r = await callAi(makeDeps({ anthropic: ai('anthropic') }), t, meta, 1000, async () => ({ output: 1, usage: { inputTokens: 20, outputTokens: 6, parts }, servedModel: 'claude-sonnet-5-5' }));
    expect(r.model).toBe('claude-sonnet-5-5');
    expect(logs().map((l) => [l.model, l.ok, l.outputTokens])).toEqual([['claude-opus-5-5', false, 1], ['claude-sonnet-5-5', true, 5]]);
  });
});

describe('AI settings', () => {
  const { enabledProviders: _e, provider: _p, assessmentProvider: _a, fallback: _f, assessmentFallback: _af, modelPrices: _m, usdToVnd: _u, ...old } = DEFAULT_AI_CONFIG;
  it('reads settings saved by the previous version', () => {
    expect(AiConfigSchema.parse(old)).toMatchObject({ enabledProviders: ['vertex'], provider: 'vertex', fallback: null, usdToVnd: 0 });
  });
  it('refuses a provider the school has not enabled, or a model of another provider', () => {
    expect(AiConfigSchema.safeParse({ ...old, provider: 'openai', model: 'gpt-6-luna' }).success).toBe(false);
    expect(AiConfigSchema.safeParse({ ...old, fallback: { provider: 'openai', model: 'gpt-6-luna' } }).success).toBe(false);
    expect(AiConfigSchema.safeParse({ ...old, model: 'gpt-6-luna' }).success).toBe(false);
    expect(AiConfigSchema.safeParse({ ...old, enabledProviders: ['vertex', 'openai'], fallback: { provider: 'openai', model: 'gpt-6-luna' } }).success).toBe(true);
  });
  it('replaces a retired model by the server model, and keeps any other choice', () => {
    const c = { ...DEFAULT_AI_CONFIG, model: 'gemini-2.5-flash', assessmentModel: 'gemini-3.8-flash' };
    expect(withLiveModels(c, 'gemini-3-flash-preview')).toMatchObject({ model: 'gemini-3-flash-preview', assessmentModel: 'gemini-3.8-flash' });
    expect(withLiveModels(c, 'gemini-2.5-flash').model).toBe('gemini-3-flash-preview');
    expect(withLiveModels(c, null).model).toBe('gemini-3-flash-preview');
  });
  it('creates paid providers only when a key is set and the offline provider is not in use', () => {
    const keys = { openaiApiKey: 'sk-x', anthropicApiKey: 'sk-ant-x' };
    const rest = { db: {} as never, auth: {} as never };
    expect(createDeps(loadConfig({ env: 'test', aiProvider: 'fake', ...keys }), rest).extraAi).toEqual({});
    const live = { env: 'test', aiProvider: 'vertex' } as const;
    const gemini = { ...rest, ai: ai2() };
    expect(Object.keys(createDeps(loadConfig({ ...live, ...keys }), gemini).extraAi).sort()).toEqual(['anthropic', 'openai']);
    expect(createDeps(loadConfig({ ...live, openaiApiKey: '', anthropicApiKey: '' }), gemini).extraAi).toEqual({});
  });
});
function ai2(): AiProvider {
  return { name: 'vertex' } as AiProvider;
}

describe('logs and old usage', () => {
  it('never logs an API key echoed by a provider', () => {
    expect(safeErrorText(new Error('Incorrect API key provided: sk-proj-abc***xyz. Check it'))).not.toMatch(/abc|xyz/);
    expect(safeErrorText(new Error('Authorization: Bearer abc.def'))).not.toContain('abc.def');
  });
  it('classifies Google speech (gRPC) errors', () => {
    expect(classifyAiError(Object.assign(new Error('7 PERMISSION_DENIED: billing account is not active'), { code: 7 }))).toBe('BILLING');
    expect(classifyAiError(Object.assign(new Error('unavailable'), { code: 14 }))).toBe('SERVER');
    expect(classifyAiError(new AiTimeoutError(1))).toBe('TIMEOUT');
  });
  it('prices old entries again by model, and keeps entries that stored their price', () => {
    const old = { kind: 'converse' as const, uid: 'u', sessionId: null, courseId: null, ok: true, day: '20261126', at: '', model: 'gemini-3-flash-preview', inputTokens: 1_000_000, outputTokens: 0, costUsd: 0.3 };
    expect(recalculated(old)).toBeCloseTo(0.5, 6);
    expect(recalculated({ ...old, unitPrice: { input: 0.3, output: 1, cacheRead: 0, cacheWrite: 0 } })).toBe(0.3);
    expect(recalculated({ ...old, model: undefined })).toBe(0.3);
  });
});
