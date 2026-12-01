import { randomUUID as uuid } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { BUILTIN_MISSIONS } from '@ecs/shared';
import { FakeAiProvider } from '../../src/ai/fake.js';
import { paths } from '../../src/paths.js';
import { dayKey, recordUsage } from '../../src/quota.js';
import { addDays } from '../../src/services/usageReport.js';
import { getTenant } from '../../src/tenants.js';
import { ALL_PROVIDERS, api, createCourse, createTenant, createUser, makeApp, type TestCtx, type TestUser } from '../helpers.js';

let ctx: TestCtx;
let tenantId: string;
let admin: TestUser;
let student: TestUser;
const today = () => dayKey(new Date());

/** Says the first line the mission expects, so an objective can be credited. */
const LINE = BUILTIN_MISSIONS.find((m) => m.id === 'M01')!.stages[0]!.sampleStudentLines[0]!;
const turn = (u: TestUser, id: string, text = LINE) => api(ctx, u, 'POST', `/api/sessions/${id}/turns`, { clientTurnId: uuid(), text });
const start = async (u: TestUser) => (await api(ctx, u, 'POST', '/api/sessions', { missionId: 'M01', restart: true })).body.session.id as string;
const logsOf = async (t: string, kind: string) => (await paths(ctx.deps.db).usageLogs(t).where('kind', '==', kind).get()).docs.map((d) => d.data());

beforeAll(async () => {
  ctx = await makeApp();
  ctx.deps.extraAi.openai = new FakeAiProvider('openai');
  tenantId = (await createTenant(ctx.deps, { controls: ALL_PROVIDERS })).id;
  admin = await createUser(ctx.deps, tenantId, 'school_admin');
  student = await createUser(ctx.deps, tenantId, 'student');
});

describe('fallback AI', () => {
  it('still credits the objective when the main AI fails', async () => {
    const settings = (await api(ctx, admin, 'GET', '/api/admin/settings')).body;
    expect(settings.providers).toEqual([{ id: 'vertex', configured: true, allowed: true }, { id: 'openai', configured: true, allowed: true }, { id: 'anthropic', configured: false, allowed: true }]);
    const ai = { ...settings.aiConfig, enabledProviders: ['vertex', 'openai'], fallback: { provider: 'openai', model: 'gpt-6-luna' } };
    expect((await api(ctx, admin, 'PUT', '/api/admin/ai-config', ai)).status).toBe(200);
    const id = await start(student);
    ctx.ai.failNext = 1;
    const r = await turn(student, id);
    expect(r.body.fallback).toBe(false);
    expect(r.body.objectivesCredited.length).toBeGreaterThan(0);
    const logs = await logsOf(tenantId, 'converse');
    expect(logs.map((l) => [l.provider, l.ok]).sort()).toEqual([['fake', false], ['openai', true]]);
    expect(logs.find((l) => l.ok)).toMatchObject({ model: 'gpt-6-luna', fallback: true, unitPrice: { input: 0.1, output: 0.5 } });
  });

  it('records which AI graded the session', async () => {
    const id = await start(student);
    await turn(student, id);
    const done = await api(ctx, student, 'POST', `/api/sessions/${id}/complete`);
    expect(done.status).toBe(200);
    const a = (await paths(ctx.deps.db).assessment(tenantId, id).get()).data()!;
    expect(a.versions.model).toBe('fake:gemini-3-flash-preview');
  });

  it('refuses a provider without a key', async () => {
    const s = (await api(ctx, admin, 'GET', '/api/admin/settings')).body.aiConfig;
    const r = await api(ctx, admin, 'PUT', '/api/admin/ai-config', { ...s, enabledProviders: ['vertex', 'anthropic'], fallback: null, provider: 'anthropic', model: 'claude-haiku-5-5' });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toContain('no API key');
  });

  it('tests one provider and reports only the kind of error', async () => {
    const ok = await api(ctx, admin, 'POST', '/api/admin/health/ai', { provider: 'openai', model: 'gpt-6-luna' });
    expect(ok.body).toMatchObject({ ok: true, provider: 'openai', model: 'gpt-6-luna' });
    const none = await api(ctx, admin, 'POST', '/api/admin/health/ai', { provider: 'anthropic', model: 'claude-haiku-5-5' });
    expect(none.body).toMatchObject({ ok: false, error: 'NOT_CONFIGURED' });
    const broken = new FakeAiProvider('openai');
    broken.ping = async () => {
      throw Object.assign(new Error('Incorrect API key provided: sk-secret'), { status: 401 });
    };
    const keep = ctx.deps.extraAi.openai;
    ctx.deps.extraAi.openai = broken;
    const bad = await api(ctx, admin, 'POST', '/api/admin/health/ai', { provider: 'openai', model: 'gpt-6-luna' });
    ctx.deps.extraAi.openai = keep;
    expect(bad.body).toMatchObject({ ok: false, error: 'AUTH' });
    expect(JSON.stringify(bad.body)).not.toContain('sk-');
  });
});

describe('usage report', () => {
  it('is for school admins only', async () => {
    const teacher = await createUser(ctx.deps, tenantId, 'teacher');
    for (const url of ['/api/admin/usage', '/api/admin/usage.csv', '/api/admin/ai-compare', '/api/admin/settings']) {
      expect((await api(ctx, student, 'GET', url)).status, url).toBe(403);
      expect((await api(ctx, teacher, 'GET', url)).status, url).toBe(403);
      expect((await api(ctx, null, 'GET', url)).status, url).toBe(401);
    }
    expect((await api(ctx, teacher, 'POST', '/api/admin/health/ai', {})).status).toBe(403);
  });

  it('the daily totals equal the log entries', async () => {
    const t = await createTenant(ctx.deps);
    const tenant = await getTenant(ctx.deps, t.id);
    const base = { kind: 'converse' as const, uid: 'u1', sessionId: null, courseId: null, provider: 'vertex', model: 'gemini-3-flash-preview' };
    await recordUsage(ctx.deps, tenant, { ...base, inputTokens: 1000, outputTokens: 100, ok: true });
    await recordUsage(ctx.deps, tenant, { ...base, ok: false, errorCode: 'BILLING', gaveUp: true });
    await recordUsage(ctx.deps, tenant, { ...base, kind: 'tts', provider: 'google', model: undefined, ttsChars: 500, ok: true });
    const doc = (await paths(ctx.deps.db).usageDaily(t.id).doc(today()).get()).data()!;
    const groups = Object.values(doc.groups) as any[];
    const logs = (await paths(ctx.deps.db).usageLogs(t.id).get()).docs.map((d) => d.data());
    expect(logs).toHaveLength(3); // recordUsage never throws, so check that nothing was lost
    const sum = (xs: any[], k: string) => xs.reduce((n, x) => n + (x[k] ?? 0), 0);
    for (const k of ['inputTokens', 'outputTokens', 'ttsChars', 'costUsd']) expect(sum(groups, k), k).toBeCloseTo(sum(logs, k), 9);
    expect(sum(groups, 'calls')).toBe(3);
    expect(groups.find((g) => g.kind === 'converse')).toMatchObject({ failures: 1, gaveUp: 1, errors: { BILLING: 1 }, okInputTokens: 1000 });
    expect(doc.health.vertex.lastErrorCode).toBe('BILLING');
  });

  it('warns about unpaid billing until a call works again', async () => {
    const t = await createTenant(ctx.deps);
    const a = await createUser(ctx.deps, t.id, 'school_admin');
    const tenant = await getTenant(ctx.deps, t.id);
    const base = { kind: 'converse' as const, uid: 'u1', sessionId: null, courseId: null, provider: 'vertex', model: 'gemini-3-flash-preview' };
    await recordUsage(ctx.deps, tenant, { ...base, ok: false, errorCode: 'BILLING' });
    expect((await api(ctx, a, 'GET', '/api/admin/usage')).body.alerts).toMatchObject([{ provider: 'vertex', code: 'BILLING' }]);
    await new Promise((r) => setTimeout(r, 5));
    await recordUsage(ctx.deps, tenant, { ...base, inputTokens: 1, outputTokens: 1, ok: true });
    expect((await api(ctx, a, 'GET', '/api/admin/usage')).body.alerts).toEqual([]);
  });

  it('counts old log entries once, next to the new daily totals, and prices them again', async () => {
    const t = await createTenant(ctx.deps);
    const a = await createUser(ctx.deps, t.id, 'school_admin');
    const p = paths(ctx.deps.db);
    const [d1, d2] = [addDays(today(), -5), addDays(today(), -3)];
    const old = { kind: 'converse', uid: 'u1', sessionId: null, courseId: null, model: 'gemini-3-flash-preview', inputTokens: 1_000_000, outputTokens: 0, costUsd: 0.3, ok: true };
    // d1: before the daily totals. d2: the first day with totals, which cover only one of its two calls.
    await p.usageLogs(t.id).add({ ...old, day: d1, month: d1.slice(0, 6), at: `${d1}-1` });
    await p.usageLogs(t.id).add({ ...old, day: d2, month: d2.slice(0, 6), at: `${d2}-1` });
    await p.usageLogs(t.id).add({ ...old, day: d2, month: d2.slice(0, 6), at: `${d2}-2`, costUsd: 0.5, provider: 'vertex', unitPrice: { input: 0.5, output: 3, cacheRead: 0, cacheWrite: 0 } });
    await p.usageDaily(t.id).doc(d2).set({ day: d2, groups: { x: { kind: 'converse', provider: 'vertex', model: 'gemini-3-flash-preview', courseId: null, calls: 1, costUsd: 0.5 } } });
    await recordUsage(ctx.deps, await getTenant(ctx.deps, t.id), { kind: 'converse', uid: 'u1', sessionId: null, courseId: null, provider: 'vertex', model: 'gemini-3-flash-preview', inputTokens: 1_000_000, outputTokens: 0, ok: true });
    const r = (await api(ctx, a, 'GET', `/api/admin/usage?from=${d1}&to=${today()}`)).body;
    expect(r.entries).toBe(4);
    expect(r.totals.costUsd).toBeCloseTo(0.3 + 0.3 + 0.5 + 0.5, 6);
    expect(r.totals.recalcUsd).toBeCloseTo(2, 6);
    // The stored cost of the old entries is unchanged.
    const stored = (await p.usageLogs(t.id).get()).docs.map((d) => d.data().costUsd as number);
    expect(stored.filter((c) => c === 0.3)).toHaveLength(2);
    const only = (await api(ctx, a, 'GET', `/api/admin/usage?from=${today()}&to=${today()}`)).body;
    expect(only.entries).toBe(1);
  });

  it('reads the entries themselves when the daily totals miss some (old version running next to this one)', async () => {
    const t = await createTenant(ctx.deps);
    const a = await createUser(ctx.deps, t.id, 'school_admin');
    const p = paths(ctx.deps.db);
    const [d0, d1] = [addDays(today(), -3), addDays(today(), -1)];
    const entry = { kind: 'converse', uid: 'u1', sessionId: null, courseId: null, model: 'gemini-3-flash-preview', inputTokens: 1_000_000, outputTokens: 0, costUsd: 0.5, ok: true };
    const tenant = await getTenant(ctx.deps, t.id);
    const now = { ...entry, kind: 'converse' as const, provider: 'vertex' };
    await p.usageDaily(t.id).doc(d0).set({ day: d0, groups: { x: { kind: 'converse', provider: 'vertex', model: entry.model, courseId: null, calls: 1, costUsd: 0.5, recalcUsd: 0 } } });
    await p.usageLogs(t.id).add({ ...entry, provider: 'vertex', day: d0, month: d0.slice(0, 6), at: `${d0}-1`, unitPrice: { input: 0.5, output: 3, cacheRead: 0, cacheWrite: 0 } });
    await recordUsage(ctx.deps, tenant, now);
    const get = async () => (await api(ctx, a, 'GET', `/api/admin/usage?from=${d0}&to=${today()}`)).body;
    expect((await get()).entries).toBe(2);
    // The old version writes only log entries: on a day without totals, and on a day that has totals.
    await p.usageLogs(t.id).add({ ...entry, day: d1, month: d1.slice(0, 6), at: `${d1}-1` });
    expect((await get()).entries).toBe(3);
    await p.usageLogs(t.id).add({ ...entry, day: today(), month: today().slice(0, 6), at: `${today()}-1` });
    const r = await get();
    expect(r.entries).toBe(4);
    expect(r.totals.recalcUsd).toBeCloseTo(2, 6);
    expect(r.truncated).toBe(false);
  });

  it('filters by provider, model and course', async () => {
    const t = await createTenant(ctx.deps);
    const a = await createUser(ctx.deps, t.id, 'school_admin');
    const c = await createCourse(ctx.deps, t.id, [], []);
    const tenant = await getTenant(ctx.deps, t.id);
    const base = { kind: 'converse' as const, uid: 'u1', sessionId: null, inputTokens: 10, outputTokens: 1, ok: true };
    await recordUsage(ctx.deps, tenant, { ...base, courseId: null, provider: 'vertex', model: 'gemini-3-flash-preview' });
    await recordUsage(ctx.deps, tenant, { ...base, courseId: c, provider: 'openai', model: 'gpt-6-luna', fallback: true });
    const get = async (q: string) => (await api(ctx, a, 'GET', `/api/admin/usage?${q}`)).body;
    const all = await get('');
    expect(all.entries).toBe(2);
    expect(all.options).toMatchObject({ providers: ['openai', 'vertex'], models: ['gemini-3-flash-preview', 'gpt-6-luna'] });
    expect((await get('provider=openai')).byModel).toMatchObject([{ provider: 'openai', model: 'gpt-6-luna', calls: 1, fallbacks: 1 }]);
    expect((await get('model=gemini-3-flash-preview')).entries).toBe(1);
    expect((await get(`courseId=${c}`)).entries).toBe(1);
  });

  it('rejects impossible or too long periods', async () => {
    for (const q of ['from=20260231&to=20260301', 'from=20260110&to=20260101', 'from=20260101&to=20261231', 'month=202613']) {
      expect((await api(ctx, admin, 'GET', `/api/admin/usage?${q}`)).status, q).toBe(400);
    }
  });

  it('exports provider, model, price and error code', async () => {
    const csv = (await api(ctx, admin, 'GET', '/api/admin/usage.csv')).raw.body;
    expect(csv).toContain('provider,model,input_tokens');
    expect(csv).toContain('error_code');
    expect(csv).toContain('gpt-6-luna');
  });

  it('compares what the same tokens would cost on every model', async () => {
    const r = (await api(ctx, admin, 'GET', '/api/admin/ai-compare')).body;
    expect(r.sample.inputTokens).toBeGreaterThan(0);
    const luna = r.estimates.find((e: any) => e.model === 'gpt-6-luna');
    expect(luna.costUsd).toBeCloseTo((r.sample.inputTokens * 0.1 + r.sample.outputTokens * 0.5) / 1e6, 9);
    expect(r.estimates.find((e: any) => e.current).model).toBe('gemini-3-flash-preview');
    expect(r.estimates.some((e: any) => e.status === 'retired')).toBe(false);
    expect(r.actual.map((a: any) => a.provider)).toContain('openai');
  });
});
