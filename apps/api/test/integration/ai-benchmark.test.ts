import { beforeAll, describe, expect, it } from 'vitest';
import type { TenantDoc } from '@ecs/shared';
import { AiOutputError } from '../../src/ai/errors.js';
import { FakeAiProvider } from '../../src/ai/fake.js';
import { paths } from '../../src/paths.js';
import { counterIds } from '../../src/quota.js';
import { BENCHMARK_CAP_USD, SAMPLES, capPrice, worstCost, type BenchmarkRun } from '../../src/services/benchmark.js';
import { ALL_PROVIDERS, api, createTenant, createUser, makeApp, type TestCtx, type TestUser } from '../helpers.js';

const GEMINI = { provider: 'vertex', model: 'gemini-3-flash-preview' };
const LUNA = { provider: 'openai', model: 'gpt-6-luna' };
const OPUS = { provider: 'anthropic', model: 'claude-opus-5-5' };
const URL = '/api/admin/ai-benchmarks';

/** Counts calls and lets a test choose tokens or an error for every call. */
class ScriptedAi extends FakeAiProvider {
  calls = 0;
  seen: string[] = [];
  usage = { inputTokens: 2000, outputTokens: 150 };
  fail: (() => unknown) | null = null;
  override async converse(i: Parameters<FakeAiProvider['converse']>[0]) {
    this.calls++;
    this.seen.push(i.studentText);
    if (this.fail) throw this.fail();
    return { ...(await super.converse(i)), usage: this.usage };
  }
  override async assess(i: Parameters<FakeAiProvider['assess']>[0]) {
    this.calls++;
    if (this.fail) throw this.fail();
    return { ...(await super.assess(i)), usage: this.usage };
  }
}

let ctx: TestCtx;
let openai: ScriptedAi;
let anthropic: ScriptedAi;

beforeAll(async () => {
  ctx = await makeApp();
});

async function school(quotas: Partial<TenantDoc['quotas']> = {}) {
  openai = new ScriptedAi('openai');
  anthropic = new ScriptedAi('anthropic');
  ctx.deps.extraAi = { openai, anthropic };
  const t = await createTenant(ctx.deps, { quotas, controls: ALL_PROVIDERS });
  return { t, admin: await createUser(ctx.deps, t.id, 'school_admin') };
}
const start = (admin: TestUser, models: object[], confirmedUsd = BENCHMARK_CAP_USD) => api(ctx, admin, 'POST', URL, { models, confirmedUsd });
async function finish(admin: TestUser, id: string, max = 200) {
  for (let i = 0; i < max; i++) {
    const r = await api(ctx, admin, 'POST', `${URL}/${id}/step`);
    expect(r.status).toBe(200);
    if (r.body.run.status !== 'running') return r.body.run;
  }
  throw new Error('run did not finish');
}
const stored = async (t: string, id: string) => (await paths(ctx.deps.db).benchmarks(t).doc(id).get()).data() as BenchmarkRun;

describe('samples', () => {
  it('cover M01–M06, always expect something from a positive line and nothing from a negative one', () => {
    const converse = SAMPLES.filter((s) => s.kind === 'converse');
    expect(new Set(converse.map((s) => s.mission.id)).size).toBe(6);
    for (const s of converse) {
      if (s.type === 'positive') expect(s.expected.length, s.id).toBeGreaterThan(0);
      else expect(s.expected, s.id).toEqual([]);
    }
    expect(new Set(SAMPLES.map((s) => s.id)).size).toBe(SAMPLES.length);
  });
});

describe('measured comparison', () => {
  it('is for school admins only', async () => {
    const { t, admin } = await school();
    const teacher = await createUser(ctx.deps, t.id, 'teacher');
    const student = await createUser(ctx.deps, t.id, 'student');
    const id = (await start(admin, [GEMINI, LUNA])).body.run.id;
    for (const u of [teacher, student]) {
      expect((await api(ctx, u, 'GET', URL)).status).toBe(403);
      expect((await start(u, [GEMINI, LUNA])).status).toBe(403);
      for (const a of ['step', 'cancel']) expect((await api(ctx, u, 'POST', `${URL}/${id}/${a}`)).status).toBe(403);
      expect((await api(ctx, u, 'GET', `${URL}/${id}/csv`)).status).toBe(403);
    }
    expect(openai.calls).toBe(0);
    const other = await school();
    expect((await api(ctx, other.admin, 'POST', `${URL}/${id}/step`)).status).toBe(404);
  });

  it('measures every sample on every model and reports the results', async () => {
    const { t, admin } = await school();
    const id = (await start(admin, [GEMINI, LUNA])).body.run.id;
    const run = await finish(admin, id);
    expect(run).toMatchObject({ status: 'done', next: SAMPLES.length * 2, total: SAMPLES.length * 2 });
    const luna = run.summary.find((s: any) => s.model === 'gpt-6-luna');
    expect(luna).toMatchObject({ calls: SAMPLES.length, validRate: 1, objectivesFound: 1, falseCredits: 0, negatives: 3, scoreGap: 0, baseline: false });
    expect(run.summary[0]).toMatchObject({ model: 'gemini-3-flash-preview', baseline: true, scoreGap: null });
    // Reservations were replaced by the real cost.
    const doc = await stored(t.id, id);
    expect(doc.spentUsd).toBeCloseTo(Object.values(doc.results).reduce((n, r) => n + r.costUsd, 0), 9);
    expect(luna.costUsd).toBeCloseTo((SAMPLES.length * (2000 * 0.1 + 150 * 0.5)) / 1e6, 9);
    // Usage is logged, but not as a student call.
    const logs = await paths(ctx.deps.db).usageLogs(t.id).where('kind', '==', 'benchmark').get();
    expect(logs.size).toBe(SAMPLES.length * 2);
    const counter = (await paths(ctx.deps.db).counter(t.id, counterIds(admin.uid, null, new Date()).userDay).get()).data();
    expect(counter?.aiCalls).toBeUndefined();
    const csv = (await api(ctx, admin, 'GET', `${URL}/${id}/csv`)).raw.body;
    expect(csv.trim().split('\r\n')).toHaveLength(SAMPLES.length * 2 + 1);
    expect((await api(ctx, admin, 'GET', URL)).body.runs[0].id).toBe(id);
    // Finished runs make no further call.
    const before = openai.calls;
    await api(ctx, admin, 'POST', `${URL}/${id}/step`);
    expect(openai.calls).toBe(before);
  });

  it('sends only the fixed samples', async () => {
    const { admin } = await school();
    await finish(admin, (await start(admin, [GEMINI, LUNA])).body.run.id);
    const texts = new Set(SAMPLES.filter((s) => s.kind === 'converse').map((s) => s.text));
    expect(openai.seen.every((x) => texts.has(x))).toBe(true);
  });

  it('counts wrong credits, missing objectives, bad JSON and grade differences', async () => {
    const { admin } = await school();
    openai.converse = async (i) => ({ output: { npcReply: 'Done!', objectivesEvidence: [{ objectiveId: i.mission.stages[0]!.objectives[0]!.id, quote: i.studentText.split(' ').slice(0, 2).join(' ') }], needsClarification: false, offTopic: false, inappropriate: false }, usage: openai.usage });
    openai.assess = async () => {
      throw new AiOutputError('bad', { inputTokens: 100, outputTokens: 10 });
    };
    const run = await finish(admin, (await start(admin, [GEMINI, LUNA])).body.run.id);
    const luna = run.summary[1];
    expect(luna.falseCredits).toBe(3);
    expect(luna.objectivesFound).toBeLessThan(1);
    expect(luna).toMatchObject({ ok: SAMPLES.length - 2, scoreStrong: null, scoreGap: null, errors: { BAD_OUTPUT: 2 } });
  });

  it('refuses invalid choices without calling any AI', async () => {
    const { admin } = await school();
    for (const models of [[GEMINI], [GEMINI, GEMINI], [GEMINI, { provider: 'openai', model: 'nope' }], [GEMINI, { provider: 'openai', model: 'claude-opus-5-5' }], [GEMINI, { provider: 'vertex', model: 'gemini-2.5-flash' }], [GEMINI, LUNA, OPUS, { provider: 'anthropic', model: 'claude-haiku-5-5' }, { provider: 'openai', model: 'gpt-6.1-terra' }]]) {
      expect((await start(admin, models)).status, JSON.stringify(models)).toBe(400);
    }
    expect((await start(admin, [GEMINI, LUNA], 0.0001)).status).toBe(400); // not the figure the admin agreed to
    delete ctx.deps.extraAi.openai;
    expect((await start(admin, [GEMINI, LUNA])).status).toBe(400);
    expect(openai.calls + anthropic.calls).toBe(0);
  });

  it('allows one unfinished run at a time, which can be cancelled', async () => {
    const { admin } = await school();
    const id = (await start(admin, [GEMINI, LUNA])).body.run.id;
    expect((await start(admin, [GEMINI, LUNA])).status).toBe(409);
    expect((await api(ctx, admin, 'POST', `${URL}/${id}/cancel`)).body.run.status).toBe('cancelled');
    await api(ctx, admin, 'POST', `${URL}/${id}/step`);
    expect(openai.calls).toBe(0);
    expect((await start(admin, [GEMINI, LUNA])).status).toBe(200);
  });
});

describe('cost limit', () => {
  it('is 0.50 USD and a full run of the two cheapest models fits easily', async () => {
    const { admin } = await school();
    expect(BENCHMARK_CAP_USD).toBe(0.5);
    const { options } = (await api(ctx, admin, 'GET', URL)).body;
    expect(options.capUsd).toBe(0.5);
    expect(options.models.find((m: any) => m.model === 'gpt-6-luna').estimateUsd).toBeLessThan(0.05);
  });

  it('refuses a run whose estimate is above the limit', async () => {
    const { t, admin } = await school();
    // Prices above the list count; the estimate must use them.
    await paths(ctx.deps.db).tenant(t.id).update({ 'controls.modelPrices': { 'claude-opus-5-5': { input: 40, output: 200, cacheRead: 4, cacheWrite: 50 } } });
    const r = await start(admin, [GEMINI, OPUS], 100);
    expect(r.status).toBe(400);
    expect(r.body.error.message).toContain('above the limit');
  });

  it('a lower school price cannot loosen the limit', async () => {
    const { t } = await school();
    const tenant = { ...t, aiConfig: { ...t.aiConfig, modelPrices: { 'claude-opus-5-5': { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } } };
    expect(capPrice(tenant, 'claude-opus-5-5', '20261201')).toMatchObject({ input: 4, output: 20 });
  });

  it('stops before the call that could pass the limit', async () => {
    const { t, admin } = await school();
    const id = (await start(admin, [LUNA, OPUS])).body.run.id;
    // Every Opus answer costs the maximum the reservation allows.
    const price = capPrice(t, 'claude-opus-5-5', '20261201');
    anthropic.usage = { inputTokens: 3000, outputTokens: 2048 };
    const run = await finish(admin, id);
    expect(run.status).toBe('capped');
    expect(run.spentUsd).toBeLessThanOrEqual(BENCHMARK_CAP_USD);
    const billed = (anthropic.calls * (3000 * price.input + 2048 * price.output) + openai.calls * (2000 * 0.1 + 150 * 0.5)) / 1e6;
    expect(billed).toBeLessThanOrEqual(BENCHMARK_CAP_USD);
    expect(anthropic.calls).toBeGreaterThan(5);
  });

  it('counts the worst case for timeouts, and nothing for rejected requests', async () => {
    const { t, admin } = await school();
    const worst = worstCost(SAMPLES[0]!, capPrice(t, 'claude-opus-5-5', '20261201'));
    let id = (await start(admin, [OPUS, LUNA])).body.run.id;
    anthropic.fail = () => Object.assign(new Error('overloaded'), { status: 529 });
    await api(ctx, admin, 'POST', `${URL}/${id}/step`);
    expect((await stored(t.id, id)).spentUsd).toBeCloseTo(worst, 9);
    await api(ctx, admin, 'POST', `${URL}/${id}/cancel`);
    id = (await start(admin, [OPUS, LUNA])).body.run.id;
    anthropic.fail = () => Object.assign(new Error('credit balance is too low'), { status: 400 });
    const r = await api(ctx, admin, 'POST', `${URL}/${id}/step`);
    expect(r.body.run.spentUsd).toBe(0);
    expect(r.body.run.summary[0].errors).toEqual({ BILLING: 1 });
  });

  it('keeps the reservation when the server dies during a call, and continues after the lock expires', async () => {
    const { t, admin } = await school();
    const id = (await start(admin, [OPUS, LUNA])).body.run.id;
    const ref = paths(ctx.deps.db).benchmarks(t.id).doc(id);
    await ref.update({ next: 1, spentUsd: 0.1, lockUntil: Date.now() + 60_000 }); // claimed, never finished
    expect((await api(ctx, admin, 'POST', `${URL}/${id}/step`)).status).toBe(409);
    await ref.update({ lockUntil: Date.now() - 1 });
    expect((await api(ctx, admin, 'POST', `${URL}/${id}/step`)).status).toBe(200);
    expect((await stored(t.id, id)).spentUsd).toBeGreaterThan(0.1);
    expect(openai.calls).toBe(1);
  });

  it('parallel steps never make the same call twice nor pass the limit', async () => {
    const { t, admin } = await school();
    const id = (await start(admin, [OPUS, LUNA])).body.run.id;
    const rs = await Promise.all([1, 2, 3, 4].map(() => api(ctx, admin, 'POST', `${URL}/${id}/step`)));
    const ok = rs.filter((r) => r.status === 200).length;
    const doc = await stored(t.id, id);
    expect(ok).toBeGreaterThan(0);
    expect(anthropic.calls + openai.calls).toBe(ok);
    expect(Object.keys(doc.results)).toHaveLength(ok);
    expect(doc.next).toBe(ok);
  });

  it('respects the monthly budget of the school', async () => {
    const { t, admin } = await school({ monthlyBudgetUsd: 5, onBudgetExceeded: 'block' });
    const id = (await start(admin, [GEMINI, LUNA])).body.run.id;
    await paths(ctx.deps.db).counter(t.id, counterIds('x', null, new Date()).tenantMonth).set({ costUsd: 5 }, { merge: true });
    expect((await api(ctx, admin, 'POST', `${URL}/${id}/step`)).body.error.code).toBe('BUDGET_EXCEEDED');
    expect(openai.calls).toBe(0);
  });

  it('never stores more than the limit even if a request asks for it', async () => {
    const { t, admin } = await school();
    const r = await api(ctx, admin, 'POST', URL, { models: [GEMINI, LUNA], confirmedUsd: 100, capUsd: 100 });
    expect((await stored(t.id, r.body.run.id)).capUsd).toBe(0.5);
    await paths(ctx.deps.db).benchmarks(t.id).doc(r.body.run.id).update({ capUsd: 100, spentUsd: 0.4999 });
    expect((await api(ctx, admin, 'POST', `${URL}/${r.body.run.id}/step`)).body.run.status).toBe('capped');
  });
});
