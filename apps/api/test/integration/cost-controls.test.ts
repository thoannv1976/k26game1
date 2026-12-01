import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONTROLS, type PlatformControls } from '@ecs/shared';
import { FakeAiProvider } from '../../src/ai/fake.js';
import { aiTargets } from '../../src/ai/router.js';
import { paths } from '../../src/paths.js';
import { counterIds, dayKey, recordUsage } from '../../src/quota.js';
import { getTenant } from '../../src/tenants.js';
import { ALL_PROVIDERS, api, createCourse, createPlatformAdmin, createTenant, createUser, makeApp, signIn, uuid, type TestCtx, type TestUser } from '../helpers.js';

/** The platform owner pays the AI bill: a school may only move inside the limits the owner sets. */
let ctx: TestCtx;
let owner: TestUser;
let t: string;
let admin: TestUser;
let teacher: TestUser;
let student: TestUser;

const controlsUrl = () => `/api/platform/tenants/${t}/controls`;
const setControls = (over: Partial<PlatformControls>) => api(ctx, owner, 'PUT', controlsUrl(), { ...DEFAULT_CONTROLS, ...over });
const spend = (usd: number) => paths(ctx.deps.db).counter(t, counterIds('x', null, new Date()).tenantMonth).set({ costUsd: usd }, { merge: true });
const settings = async () => (await api(ctx, admin, 'GET', '/api/admin/settings')).body;
const play = async () => {
  const id = (await api(ctx, student, 'POST', '/api/sessions', { missionId: 'M01', restart: true })).body.session.id as string;
  return () => api(ctx, student, 'POST', `/api/sessions/${id}/turns`, { clientTurnId: uuid(), text: 'Hello, I would like to check in.' });
};

beforeAll(async () => {
  ctx = await makeApp();
  ctx.deps.extraAi = { openai: new FakeAiProvider('openai'), anthropic: new FakeAiProvider('anthropic') };
  owner = await createPlatformAdmin(ctx.deps);
});
beforeEach(async () => {
  t = (await createTenant(ctx.deps)).id;
  [admin, teacher, student] = await Promise.all([createUser(ctx.deps, t, 'school_admin'), createUser(ctx.deps, t, 'teacher'), createUser(ctx.deps, t, 'student')]);
});

describe('hard monthly limit', () => {
  it('stops AI at the limit even if the school only warns and has no budget of its own', async () => {
    expect((await setControls({ monthlyCapUsd: 3 })).status).toBe(200);
    const q = (await settings()).quotas;
    expect((await api(ctx, admin, 'PUT', '/api/admin/quotas', { ...q, monthlyBudgetUsd: 0, onBudgetExceeded: 'warn_only' })).status).toBe(200);
    const turn = await play();
    await spend(2.99);
    expect((await turn()).status).toBe(200);
    await spend(3);
    expect((await turn()).body.error.code).toBe('BUDGET_EXCEEDED');
    // No new games, connection tests or comparison runs either.
    expect((await api(ctx, student, 'POST', '/api/sessions', { missionId: 'M02' })).body.error.code).toBe('BUDGET_EXCEEDED');
    expect((await api(ctx, admin, 'POST', '/api/admin/health/ai', {})).body.error.code).toBe('BUDGET_EXCEEDED');
    const models = [{ provider: 'vertex', model: 'gemini-3-flash-preview' }, { provider: 'vertex', model: 'gemini-3.5-flash-lite' }];
    expect((await api(ctx, admin, 'POST', '/api/admin/ai-benchmarks', { models, confirmedUsd: 0.5 })).body.error.code).toBe('BUDGET_EXCEEDED');
    // The owner can raise it, and play goes on.
    await setControls({ monthlyCapUsd: 4 });
    expect((await turn()).status).toBe(200);
  });

  it('lets the school go lower but not higher, for the school and for a class', async () => {
    await setControls({ monthlyCapUsd: 50 });
    const q = (await settings()).quotas;
    expect(q.monthlyBudgetUsd).toBe(50); // the stored 100 counts as the limit
    const put = (n: number) => api(ctx, admin, 'PUT', '/api/admin/quotas', { ...q, monthlyBudgetUsd: n });
    expect((await put(50.01)).status).toBe(400);
    expect((await put(100_000)).status).toBe(400);
    expect((await put(20)).status).toBe(200);
    const c = await createCourse(ctx.deps, t, [teacher.uid], [student.uid]);
    const course = (n: number | null) => api(ctx, admin, 'PATCH', `/api/admin/courses/${c}`, { monthlyBudgetUsd: n });
    expect((await course(51)).status).toBe(400);
    expect((await course(10)).status).toBe(200);
    expect((await api(ctx, admin, 'POST', '/api/admin/courses', { code: 'X', name: 'X', monthlyBudgetUsd: 51 })).status).toBe(400);
  });

  it('a limit of 0 switches AI off', async () => {
    const turn = await play();
    await setControls({ monthlyCapUsd: 0 });
    expect((await turn()).body.error.code).toBe('BUDGET_EXCEEDED');
  });
});

describe('prices', () => {
  it('a school cannot make its usage look free', async () => {
    const ai = (await settings()).aiConfig;
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const r = await api(ctx, admin, 'PUT', '/api/admin/ai-config', { ...ai, pricing: { inputTokensPer1M: 0, outputTokensPer1M: 0, sttPerMinute: 0, ttsPer1MChars: 0 }, modelPrices: { 'gemini-3-flash-preview': zero } });
    expect(r.status).toBe(200);
    expect(r.body.aiConfig).toMatchObject({ pricing: DEFAULT_CONTROLS.pricing, modelPrices: {} });
    // Nor with values that were stored before the limits existed.
    await paths(ctx.deps.db).tenant(t).update({ 'aiConfig.modelPrices': { 'gemini-3-flash-preview': zero }, 'aiConfig.pricing.ttsPer1MChars': 0 });
    const tenant = await getTenant(ctx.deps, t);
    const base = { uid: student.uid, sessionId: null, courseId: null, ok: true };
    await recordUsage(ctx.deps, tenant, { ...base, kind: 'converse', provider: 'vertex', model: 'gemini-3-flash-preview', inputTokens: 1_000_000, outputTokens: 0 });
    await recordUsage(ctx.deps, tenant, { ...base, kind: 'tts', provider: 'google', ttsChars: 1_000_000 });
    const counter = (await paths(ctx.deps.db).counter(t, counterIds('x', null, new Date()).tenantMonth).get()).data()!;
    expect(counter.costUsd).toBeCloseTo(0.5 + 16, 6);
  });

  it('the owner price is used, and zero is refused', async () => {
    expect((await setControls({ modelPrices: { 'gemini-3-flash-preview': { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } })).status).toBe(400);
    expect((await setControls({ modelPrices: { 'gemini-3-flash-preview': { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 } } })).status).toBe(200);
    await recordUsage(ctx.deps, await getTenant(ctx.deps, t), { kind: 'converse', uid: 'u', sessionId: null, courseId: null, provider: 'vertex', model: 'gemini-3-flash-preview', inputTokens: 1_000_000, outputTokens: 0, ok: true });
    expect((await paths(ctx.deps.db).counter(t, counterIds('x', null, new Date()).tenantMonth).get()).data()!.costUsd).toBeCloseTo(1, 6);
  });
});

describe('providers and models', () => {
  const opus = { provider: 'anthropic', model: 'claude-opus-5-5' };

  it('a school cannot turn on a provider or choose a model the owner has not allowed', async () => {
    const s = await settings();
    expect(s.providers.map((p: any) => p.allowed)).toEqual([true, false, false]);
    const put = (over: object) => api(ctx, admin, 'PUT', '/api/admin/ai-config', { ...s.aiConfig, ...over });
    expect((await put({ enabledProviders: ['vertex', 'anthropic'] })).status).toBe(400);
    expect((await put({ enabledProviders: ['vertex', 'anthropic'], ...opus })).status).toBe(400);
    expect((await put({ enabledProviders: ['vertex', 'anthropic'], fallback: opus })).status).toBe(400);
    expect((await put({ model: 'some-model-without-a-price' })).status).toBe(400);
    expect((await api(ctx, admin, 'POST', '/api/admin/health/ai', opus)).status).toBe(403);
    expect((await api(ctx, admin, 'POST', '/api/admin/ai-benchmarks', { models: [opus, { provider: 'vertex', model: 'gemini-3-flash-preview' }], confirmedUsd: 0.5 })).status).toBe(403);
    expect((await api(ctx, admin, 'GET', '/api/admin/ai-benchmarks')).body.options.models.every((m: any) => m.provider === 'vertex')).toBe(true);
  });

  it('withdrawing a permission works on the next call and gives the choice back later', async () => {
    await setControls(ALL_PROVIDERS);
    const s = await settings();
    expect((await api(ctx, admin, 'PUT', '/api/admin/ai-config', { ...s.aiConfig, enabledProviders: ['vertex', 'anthropic'], ...opus })).status).toBe(200);
    const main = async () => aiTargets(ctx.deps, await getTenant(ctx.deps, t), 'converse')[0]!.model;
    expect(await main()).toBe('claude-opus-5-5');
    const r = await setControls({});
    expect(r.body.blocked).toEqual([opus]);
    expect(await main()).toBe('gemini-3-flash-preview');
    expect((await settings()).aiConfig).toMatchObject({ provider: 'vertex', model: 'gemini-3-flash-preview' });
    expect((await api(ctx, owner, 'GET', controlsUrl())).body.blocked).toEqual([opus]);
    await setControls(ALL_PROVIDERS);
    expect(await main()).toBe('claude-opus-5-5');
  });

  it('cancels a comparison run whose model is no longer allowed', async () => {
    await setControls(ALL_PROVIDERS);
    const id = (await api(ctx, admin, 'POST', '/api/admin/ai-benchmarks', { models: [{ provider: 'vertex', model: 'gemini-3-flash-preview' }, { provider: 'openai', model: 'gpt-6-luna' }], confirmedUsd: 0.5 })).body.run.id;
    await setControls({});
    expect((await api(ctx, admin, 'POST', `/api/admin/ai-benchmarks/${id}/step`)).body.run.status).toBe('cancelled');
  });
});

describe('who may do what', () => {
  it('only the platform owner reaches the limits, the list of administrators and the cross-school report', async () => {
    const calls = [['GET', controlsUrl()], ['PUT', controlsUrl()], ['PUT', `/api/platform/tenants/${t}/admins`], ['GET', '/api/platform/costs'], ['GET', '/api/platform/costs.csv']] as const;
    for (const u of [admin, teacher, student]) for (const [m, url] of calls) expect((await api(ctx, u, m, url, m === 'PUT' ? { ...DEFAULT_CONTROLS, uid: u.uid, admin: true } : undefined)).status, `${m} ${url}`).toBe(403);
  });

  it('no school route can write the limits or the list', async () => {
    const s = await settings();
    const extra = { controls: { monthlyCapUsd: 100_000 }, adminUids: [student.uid] };
    await api(ctx, admin, 'PUT', '/api/admin/ai-config', { ...s.aiConfig, ...extra });
    await api(ctx, admin, 'PUT', '/api/admin/quotas', { ...s.quotas, ...extra });
    await api(ctx, admin, 'PUT', '/api/admin/school', { name: 'New name', allowedEmailDomains: [], ...extra });
    const doc = (await paths(ctx.deps.db).tenant(t).get()).data()!;
    expect(doc.controls).toBeUndefined();
    expect(doc.adminUids).toBeUndefined();
  });

  it('a teacher sees the cost of their own class only', async () => {
    const mine = await createCourse(ctx.deps, t, [teacher.uid], [student.uid]);
    const other = await createCourse(ctx.deps, t, [], []);
    const tenant = await getTenant(ctx.deps, t);
    const base = { kind: 'converse' as const, uid: student.uid, sessionId: null, provider: 'vertex', model: 'gemini-3-flash-preview', outputTokens: 0, ok: true };
    await recordUsage(ctx.deps, tenant, { ...base, courseId: mine, inputTokens: 1_000_000 });
    await recordUsage(ctx.deps, tenant, { ...base, courseId: other, inputTokens: 4_000_000 });
    const r = await api(ctx, teacher, 'GET', `/api/teacher/classes/${mine}/cost`);
    expect(r.body).toMatchObject({ totalUsd: 0.5, llmUsd: 0.5, calls: 1 });
    expect(JSON.stringify(r.body)).not.toContain(student.uid);
    expect((await api(ctx, teacher, 'GET', `/api/teacher/classes/${other}/cost`)).status).toBe(403);
    expect((await api(ctx, student, 'GET', `/api/teacher/classes/${mine}/cost`)).status).toBe(403);
    expect((await api(ctx, teacher, 'GET', '/api/admin/usage')).status).toBe(403);
  });
});

describe('class of a game', () => {
  const start = (u: TestUser, body: object = {}) => api(ctx, u, 'POST', '/api/sessions', { missionId: 'M01', restart: true, ...body });
  const session = async (id: string) => (await paths(ctx.deps.db).session(t, id).get()).data()!;
  const say = (u: TestUser, id: string) => api(ctx, u, 'POST', `/api/sessions/${id}/turns`, { clientTurnId: uuid(), text: 'Hello, I would like to check in.' });
  const spendClass = (c: string, usd: number) => paths(ctx.deps.db).counter(t, counterIds('x', c, new Date()).courseMonth!).set({ costUsd: usd }, { merge: true });

  it('counts free play towards the only class of the student, including its budget', async () => {
    const c = await createCourse(ctx.deps, t, [teacher.uid], [student.uid]);
    const id = (await start(student)).body.session.id;
    expect(await session(id)).toMatchObject({ courseId: c, assignmentId: null });
    expect((await say(student, id)).status).toBe(200);
    const cost = (await api(ctx, teacher, 'GET', `/api/teacher/classes/${c}/cost`)).body;
    expect(cost).toMatchObject({ sessions: 1, calls: 1 });
    expect(cost.totalUsd).toBeGreaterThan(0);
    await paths(ctx.deps.db).course(t, c).update({ monthlyBudgetUsd: 1 });
    await spendClass(c, 1);
    expect((await say(student, id)).body.error.code).toBe('BUDGET_EXCEEDED');
  });

  it('leaves the assessment and the LMS evidence of free play as they were', async () => {
    const c = await createCourse(ctx.deps, t, [teacher.uid], [student.uid]);
    const id = (await start(student)).body.session.id;
    await say(student, id);
    await api(ctx, student, 'POST', `/api/sessions/${id}/complete`);
    expect((await paths(ctx.deps.db).assessment(t, id).get()).data()).toMatchObject({ courseId: null });
    // A game of an assignment still reports its class.
    const a = (await api(ctx, teacher, 'POST', '/api/teacher/assignments', { courseId: c, missionId: 'M01' })).body.assignment;
    const id2 = (await start(student, { assignmentId: a.id })).body.session.id;
    await say(student, id2);
    await api(ctx, student, 'POST', `/api/sessions/${id2}/complete`);
    expect((await paths(ctx.deps.db).assessment(t, id2).get()).data()).toMatchObject({ courseId: c });
  });

  it('is linked to the assignment when a free game is resumed from it', async () => {
    const c = await createCourse(ctx.deps, t, [teacher.uid], [student.uid]);
    const id = (await start(student)).body.session.id;
    const a = (await api(ctx, teacher, 'POST', '/api/teacher/assignments', { courseId: c, missionId: 'M01' })).body.assignment;
    expect((await start(student, { assignmentId: a.id, restart: false })).body).toMatchObject({ resumed: true, session: { id } });
    expect(await session(id)).toMatchObject({ courseId: c, assignmentId: a.id });
  });

  it('is left to the school for staff, several classes or no class', async () => {
    expect(await session((await start(student)).body.session.id)).toMatchObject({ courseId: null });
    await createCourse(ctx.deps, t, [], [student.uid, teacher.uid]);
    expect(await session((await start(teacher)).body.session.id)).toMatchObject({ courseId: null });
    await createCourse(ctx.deps, t, [], [student.uid]);
    expect(await session((await start(student)).body.session.id)).toMatchObject({ courseId: null });
  });

  it('never looks at classes of another school', async () => {
    const t2 = (await createTenant(ctx.deps)).id;
    await paths(ctx.deps.db).courses(t2).doc('foreign').set({ id: 'foreign', tenantId: t2, code: 'X', name: 'X', teacherIds: [], studentIds: [student.uid], monthlyBudgetUsd: null, createdAt: '' });
    expect(await session((await start(student)).body.session.id)).toMatchObject({ courseId: null });
  });
});

describe('cross-school report', () => {
  it('adds up every school, and contains no student data', async () => {
    const tenant = await getTenant(ctx.deps, t);
    const base = { uid: student.uid, sessionId: null, courseId: null, ok: true };
    await recordUsage(ctx.deps, tenant, { ...base, kind: 'converse', provider: 'vertex', model: 'gemini-3-flash-preview', inputTokens: 1_000_000, outputTokens: 0 });
    await recordUsage(ctx.deps, tenant, { ...base, kind: 'tts', provider: 'google', ttsChars: 62_500 });
    await recordUsage(ctx.deps, tenant, { ...base, kind: 'converse', provider: 'vertex', model: 'gemini-3-flash-preview', ok: false, errorCode: 'BILLING' });
    const r = await api(ctx, owner, 'GET', '/api/platform/costs');
    expect(r.status).toBe(200);
    const s = r.body.schools.find((x: any) => x.id === t);
    expect(s).toMatchObject({ calls: 3, failures: 1, admins: 1, capUsd: 100, limitUsd: 100 });
    expect(s.llmUsd).toBeCloseTo(0.5, 6);
    expect(s.ttsUsd).toBeCloseTo(1, 6);
    expect(s.totalUsd).toBeCloseTo(1.5, 6);
    expect(s.countedUsd).toBeCloseTo(1.5, 6);
    expect(s.byProvider.google).toBeCloseTo(1, 6);
    expect(s.history).toHaveLength(6);
    expect(s.history[5]).toMatchObject({ month: dayKey(new Date()).slice(0, 6) });
    expect(s.alerts).toMatchObject([{ provider: 'vertex', code: 'BILLING' }]);
    expect(r.body.totalUsd).toBeCloseTo(r.body.schools.reduce((n: number, x: any) => n + x.totalUsd, 0), 6);
    expect(JSON.stringify(r.body)).not.toContain(student.uid);
    const csv = (await api(ctx, owner, 'GET', '/api/platform/costs.csv')).raw.body;
    expect(csv).toContain(t);
    expect(csv).not.toContain(student.uid);
    expect((await api(ctx, owner, 'GET', '/api/platform/costs?month=202613')).status).toBe(400);
  });
});

describe('school administrators', () => {
  const setAdmin = (uid: string, on: boolean) => api(ctx, owner, 'PUT', `/api/platform/tenants/${t}/admins`, { uid, admin: on });

  it('listing a teacher gives admin rights at once, without changing the claims shared with the other games', async () => {
    expect((await api(ctx, teacher, 'GET', '/api/admin/usage')).status).toBe(403);
    expect((await setAdmin(teacher.uid, true)).status).toBe(200);
    expect((await api(ctx, teacher, 'GET', '/api/admin/usage')).status).toBe(200); // same token as before
    expect((await api(ctx, teacher, 'GET', '/api/me')).body.user.role).toBe('school_admin');
    expect((await ctx.deps.auth.getUser(teacher.uid)).customClaims).toEqual({ tenantId: t, role: 'teacher' });
    expect((await setAdmin(teacher.uid, false)).status).toBe(200);
    expect((await api(ctx, teacher, 'GET', '/api/admin/usage')).status).toBe(403);
    expect((await api(ctx, teacher, 'GET', '/api/me')).body.user.role).toBe('teacher');
    const log = (await api(ctx, admin, 'GET', '/api/admin/audit-logs')).body.logs.map((l: any) => l.action);
    expect(log).toEqual(expect.arrayContaining(['tenant.admin_add', 'tenant.admin_remove']));
  });

  it('refuses students, strangers and accounts of another school', async () => {
    expect((await setAdmin(student.uid, true)).status).toBe(400);
    expect((await setAdmin('nobody', true)).status).toBe(404);
    const t2 = (await createTenant(ctx.deps)).id;
    const other = await createUser(ctx.deps, t2, 'teacher');
    expect((await setAdmin(other.uid, true)).status).toBe(404);
    expect((await api(ctx, owner, 'GET', controlsUrl())).body.staff.map((x: any) => x.uid).sort()).toEqual([admin.uid, teacher.uid].sort());
  });

  it('the owner can also remove a direct administrator, whose claims still say school_admin', async () => {
    expect((await api(ctx, admin, 'GET', '/api/admin/usage')).status).toBe(200);
    await setAdmin(admin.uid, false);
    expect((await api(ctx, admin, 'GET', '/api/admin/usage')).status).toBe(403);
  });

  it('a school cannot appoint administrators itself', async () => {
    const extra = { displayName: 'New Admin', role: 'school_admin' };
    expect((await api(ctx, admin, 'POST', '/api/admin/users', { email: `n-${uuid()}@test.edu.vn`, ...extra })).status).toBe(403);
    expect((await api(ctx, admin, 'PATCH', `/api/admin/users/${teacher.uid}`, { role: 'school_admin' })).status).toBe(403);
    const r = await api(ctx, admin, 'POST', '/api/admin/users/import', { csv: `n-${uuid()}@test.edu.vn,New Admin,school_admin` });
    expect(r.body.imported).toBe(0);
    // Nor remove one the owner appointed, directly or by adding the account again.
    await setAdmin(teacher.uid, true);
    expect((await api(ctx, admin, 'PATCH', `/api/admin/users/${teacher.uid}`, { role: 'student' })).status).toBe(403);
    expect((await api(ctx, admin, 'POST', '/api/admin/users', { email: teacher.email, displayName: 'X', role: 'student', password: 'Taken-over-123' })).status).toBe(409);
    await expect(signIn(teacher.email)).resolves.toBeTruthy();
  });

  it('a school cannot take over the account of the platform owner', async () => {
    const r = await api(ctx, admin, 'POST', '/api/admin/users', { email: owner.email, displayName: 'X', role: 'student', password: 'Taken-over-123' });
    expect(r.status).toBe(409);
    await expect(signIn(owner.email)).resolves.toBeTruthy();
    expect((await ctx.deps.auth.getUser(owner.uid)).customClaims).toEqual({ role: 'platform_admin' });
  });

  it('ignores school_admin claims that another game gave', async () => {
    // A teacher whose shared claims were raised elsewhere, and an account this game has never seen.
    await ctx.deps.auth.setCustomUserClaims(teacher.uid, { tenantId: t, role: 'school_admin' });
    const raised = { ...teacher, token: await signIn(teacher.email) };
    expect((await api(ctx, raised, 'GET', '/api/admin/usage')).status).toBe(403);
    const email = `other-game-${uuid().slice(0, 8)}@test.edu.vn`;
    const rec = await ctx.deps.auth.createUser({ email, password: 'Test-password-123' });
    await ctx.deps.auth.setCustomUserClaims(rec.uid, { tenantId: t, role: 'school_admin' });
    const stranger = { uid: rec.uid, email, token: await signIn(email) };
    expect((await api(ctx, stranger, 'GET', '/api/me')).body.user.role).toBe('teacher');
    expect((await api(ctx, stranger, 'GET', '/api/admin/usage')).status).toBe(403);
  });
});
