import type { FastifyInstance } from 'fastify';
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import { AI_PROVIDERS, AiChoiceSchema, AiConfigSchema, LevelSchema, QuotaConfigSchema, RoleSchema, allowedModelIds, controlsOf, isAllowed, toCsv, type AiChoice, type CourseDoc, type TenantDoc, type UserDoc } from '@ecs/shared';
import { parseBody } from '../app.js';
import { requireTenantMember } from '../auth.js';
import type { Deps } from '../deps.js';
import { ApiError, notFound } from '../errors.js';
import { paths } from '../paths.js';
import { getTenant } from '../tenants.js';
import { audit } from '../audit.js';
import { classifyAiError, safeErrorText } from '../ai/errors.js';
import { providerFor } from '../ai/router.js';
import { assertBudget, monthCost, monthKey, recordUsage } from '../quota.js';
import { withTimeout } from '../services/retry.js';
import { cancelBenchmark, getBenchmark, listBenchmarks, benchmarkOptions, runView, startBenchmark, stepBenchmark } from '../services/benchmark.js';
import { LOG_LIMIT, MAX_REPORT_DAYS, addDays, compareEstimate, isRealDay, monthRange, providerOf, recalculated, usageReport, type StoredLog } from '../services/usageReport.js';
import { NewUserSchema, deleteUserData, parseUserCsv, provisionUser } from '../services/users.js';
import { approveMission, getMissionAdmin, listMissionsAdmin, saveMissionDraft, seedBuiltinMissions, setMissionArchived } from '../services/missions.js';

const ADMIN = ['school_admin'] as const;
const CONTENT_EDITORS = ['teacher', 'school_admin'] as const;

export async function adminRoutes(app: FastifyInstance, deps: Deps) {
  const p = paths(deps.db);

  const noNewAdmins = () => new ApiError('FORBIDDEN', 'Only the platform administrator can appoint school administrators');
  const overCap = (cap: number) => new ApiError('VALIDATION', 'Invalid request', [{ path: 'monthlyBudgetUsd', message: `The limit set by the platform administrator is $${cap}` }]);

  /* ---------------- users ---------------- */
  app.get('/api/admin/users', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const snap = await p.users(m.tenantId).limit(2000).get();
    return {
      users: snap.docs
        .map((d) => d.data() as UserDoc)
        .map((u) => ({ uid: u.uid, email: u.email, displayName: u.displayName, role: u.role, studentCode: u.studentCode ?? '', level: u.level, courseIds: u.courseIds, xp: u.xp, disabled: u.disabled, createdAt: u.createdAt }))
        .sort((a, b) => a.displayName.localeCompare(b.displayName)),
    };
  });

  app.post('/api/admin/users', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const body = parseBody(NewUserSchema, req.body);
    if (body.role === 'school_admin') throw noNewAdmins();
    const r = await provisionUser(deps, { id: m.tenantId }, body);
    await audit(deps, m, m.tenantId, 'user.create', r.uid, { email: body.email, role: body.role });
    return { uid: r.uid, created: r.created, temporaryPassword: r.password };
  });

  app.post('/api/admin/users/import', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const text = typeof req.body === 'string' ? req.body : parseBody(z.object({ csv: z.string().max(500_000) }), req.body).csv;
    const courses = (await p.courses(m.tenantId).get()).docs.map((d) => d.data() as CourseDoc);
    const { rows, errors } = parseUserCsv(text, courses);
    if (rows.length > 1000) throw new ApiError('VALIDATION', 'Import at most 1000 users at a time');
    const results: { email: string; uid?: string; created?: boolean; temporaryPassword?: string | null; error?: string }[] = [];
    for (const row of rows) {
      try {
        if (row.role === 'school_admin') throw noNewAdmins();
        const r = await provisionUser(deps, { id: m.tenantId }, row);
        results.push({ email: row.email, uid: r.uid, created: r.created, temporaryPassword: r.password });
      } catch (e) {
        results.push({ email: row.email, error: (e as Error).message });
      }
    }
    await audit(deps, m, m.tenantId, 'user.import', 'csv', { rows: rows.length, errors: errors.length });
    return { imported: results.filter((r) => r.uid).length, results, errors };
  });

  app.patch('/api/admin/users/:uid', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const { uid } = req.params as { uid: string };
    const body = parseBody(
      z.object({
        displayName: z.string().trim().min(1).max(120).optional(),
        role: RoleSchema.exclude(['platform_admin']).optional(),
        level: LevelSchema.optional(),
        studentCode: z.string().max(40).optional(),
        disabled: z.boolean().optional(),
        resetPassword: z.boolean().optional(),
      }),
      req.body,
    );
    const ref = p.user(m.tenantId, uid);
    const user = (await ref.get()).data() as UserDoc | undefined;
    if (!user) throw notFound('User');
    if (uid === m.uid && (body.role || body.disabled)) throw new ApiError('VALIDATION', 'You cannot change your own role or disable yourself');
    if (body.role && body.role !== user.role) {
      if (body.role === 'school_admin') throw noNewAdmins();
      const t = (await p.tenant(m.tenantId).get()).data() as TenantDoc;
      if (t.adminUids?.includes(uid)) throw new ApiError('FORBIDDEN', 'Only the platform administrator can change the role of this administrator');
    }
    const { resetPassword, ...fields } = body;
    // A new password lets the caller sign in as that person, so it is not given for administrators (other than oneself).
    if (resetPassword && uid !== m.uid) {
      const t = (await p.tenant(m.tenantId).get()).data() as TenantDoc;
      const claims = (await deps.auth.getUser(uid)).customClaims ?? {};
      if (user.role === 'school_admin' || t.adminUids?.includes(uid) || claims.role === 'platform_admin') {
        throw new ApiError('FORBIDDEN', 'The password of an administrator cannot be reset here');
      }
    }
    if (Object.keys(fields).length) await ref.update(fields); // Firestore refuses an empty update
    if (body.role) await deps.auth.setCustomUserClaims(uid, { tenantId: m.tenantId, role: body.role });
    if (body.disabled !== undefined) {
      await deps.auth.updateUser(uid, { disabled: body.disabled });
      if (body.disabled) await deps.auth.revokeRefreshTokens(uid);
    }
    if (body.role) await deps.auth.revokeRefreshTokens(uid); // force a token refresh with the new role
    let temporaryPassword: string | null = null;
    if (resetPassword) {
      const { generatePassword } = await import('../services/users.js');
      temporaryPassword = generatePassword();
      await deps.auth.updateUser(uid, { password: temporaryPassword });
    }
    await audit(deps, m, m.tenantId, 'user.update', uid, { ...fields, resetPassword: Boolean(resetPassword) });
    return { ok: true, temporaryPassword };
  });

  app.delete('/api/admin/users/:uid', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const { uid } = req.params as { uid: string };
    if (uid === m.uid) throw new ApiError('VALIDATION', 'You cannot delete yourself');
    const user = (await p.user(m.tenantId, uid).get()).data() as UserDoc | undefined;
    if (!user) throw notFound('User');
    const r = await deleteUserData(deps, m.tenantId, uid);
    await audit(deps, m, m.tenantId, 'user.delete_data', uid, { email: user.email, sessions: r.sessions });
    return { ok: true, ...r };
  });

  /* ---------------- courses ---------------- */
  app.get('/api/admin/courses', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const snap = await p.courses(m.tenantId).get();
    return { courses: snap.docs.map((d) => d.data() as CourseDoc).sort((a, b) => a.code.localeCompare(b.code)) };
  });

  const CourseInput = z.object({
    code: z.string().trim().min(1).max(40),
    name: z.string().trim().min(1).max(200),
    teacherIds: z.array(z.string()).max(50).default([]),
    studentIds: z.array(z.string()).max(1000).default([]),
    monthlyBudgetUsd: z.number().min(0).max(100000).nullable().default(null),
  });

  async function syncMembership(tenantId: string, courseId: string, before: CourseDoc | null, after: { teacherIds: string[]; studentIds: string[] }) {
    const prev = new Set([...(before?.teacherIds ?? []), ...(before?.studentIds ?? [])]);
    const next = new Set([...after.teacherIds, ...after.studentIds]);
    const batch = deps.db.batch();
    for (const uid of next) if (!prev.has(uid)) batch.set(p.user(tenantId, uid), { courseIds: FieldValue.arrayUnion(courseId) }, { merge: true });
    for (const uid of prev) if (!next.has(uid)) batch.set(p.user(tenantId, uid), { courseIds: FieldValue.arrayRemove(courseId) }, { merge: true });
    await batch.commit();
  }

  async function validateMembers(tenantId: string, ids: string[], role: 'teacher' | 'student') {
    if (!ids.length) return;
    const snaps = await deps.db.getAll(...ids.map((id) => p.user(tenantId, id)));
    for (const s of snaps) {
      const u = s.data() as UserDoc | undefined;
      if (!u) throw new ApiError('VALIDATION', `Unknown user ${s.id}`);
      if (role === 'teacher' && !['teacher', 'school_admin'].includes(u.role)) throw new ApiError('VALIDATION', `${u.email} is not a teacher`);
      if (role === 'student' && u.role !== 'student') throw new ApiError('VALIDATION', `${u.email} is not a student`);
    }
  }

  async function checkCourseBudget(tenantId: string, budget: number | null | undefined) {
    const cap = controlsOf(await getTenant(deps, tenantId)).monthlyCapUsd;
    if (budget && budget > cap) throw overCap(cap);
  }

  app.post('/api/admin/courses', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const body = parseBody(CourseInput, req.body);
    await checkCourseBudget(m.tenantId, body.monthlyBudgetUsd);
    await validateMembers(m.tenantId, body.teacherIds, 'teacher');
    await validateMembers(m.tenantId, body.studentIds, 'student');
    const ref = p.courses(m.tenantId).doc();
    const doc: CourseDoc = { id: ref.id, tenantId: m.tenantId, ...body, createdAt: deps.now().toISOString() };
    await ref.set(doc);
    await syncMembership(m.tenantId, ref.id, null, doc);
    await audit(deps, m, m.tenantId, 'course.create', ref.id, { code: body.code });
    return { course: doc };
  });

  app.patch('/api/admin/courses/:id', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const body = parseBody(CourseInput.partial(), req.body);
    const ref = p.course(m.tenantId, (req.params as { id: string }).id);
    const before = (await ref.get()).data() as CourseDoc | undefined;
    if (!before) throw notFound('Course');
    if (body.monthlyBudgetUsd !== before.monthlyBudgetUsd) await checkCourseBudget(m.tenantId, body.monthlyBudgetUsd);
    if (body.teacherIds) await validateMembers(m.tenantId, body.teacherIds, 'teacher');
    if (body.studentIds) await validateMembers(m.tenantId, body.studentIds, 'student');
    const after = { ...before, ...body };
    await ref.set(after);
    await syncMembership(m.tenantId, before.id, before, after);
    await audit(deps, m, m.tenantId, 'course.update', before.id, { fields: Object.keys(body) });
    return { course: after };
  });

  app.delete('/api/admin/courses/:id', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const ref = p.course(m.tenantId, (req.params as { id: string }).id);
    const before = (await ref.get()).data() as CourseDoc | undefined;
    if (!before) throw notFound('Course');
    await syncMembership(m.tenantId, before.id, before, { teacherIds: [], studentIds: [] });
    await ref.delete();
    await audit(deps, m, m.tenantId, 'course.delete', before.id, { code: before.code });
    return { ok: true };
  });

  /* ---------------- mission bank ---------------- */
  app.get('/api/admin/missions', async (req) => {
    const m = requireTenantMember(req.authUser, [...CONTENT_EDITORS]);
    return { missions: await listMissionsAdmin(deps, m.tenantId) };
  });

  app.get('/api/admin/missions/:id', async (req) => {
    const m = requireTenantMember(req.authUser, [...CONTENT_EDITORS]);
    return getMissionAdmin(deps, m.tenantId, (req.params as { id: string }).id);
  });

  app.put('/api/admin/missions/:id', async (req) => {
    const m = requireTenantMember(req.authUser, [...CONTENT_EDITORS]);
    const body = parseBody(z.object({ content: z.unknown(), note: z.string().max(500).default('') }), req.body);
    const id = (req.params as { id: string }).id;
    const r = await saveMissionDraft(deps, m.tenantId, id, body.content, m.uid, body.note);
    await audit(deps, m, m.tenantId, 'mission.draft', id, r);
    return r;
  });

  app.post('/api/admin/missions/:id/approve', async (req) => {
    const m = requireTenantMember(req.authUser, [...CONTENT_EDITORS]);
    const body = parseBody(z.object({ version: z.number().int().min(1) }), req.body);
    const id = (req.params as { id: string }).id;
    const r = await approveMission(deps, m.tenantId, id, body.version, m.uid);
    await audit(deps, m, m.tenantId, 'mission.approve', id, r);
    return r;
  });

  app.post('/api/admin/missions/:id/archive', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const body = parseBody(z.object({ archived: z.boolean() }), req.body);
    const id = (req.params as { id: string }).id;
    const r = await setMissionArchived(deps, m.tenantId, id, body.archived);
    await audit(deps, m, m.tenantId, 'mission.archive', id, r);
    return r;
  });

  app.post('/api/admin/missions/seed', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const r = await seedBuiltinMissions(deps, m.tenantId);
    await audit(deps, m, m.tenantId, 'mission.seed', 'builtin', r);
    return r;
  });

  /* ---------------- AI configuration & quotas ---------------- */
  app.get('/api/admin/settings', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const t = await getTenant(deps, m.tenantId);
    const controls = controlsOf(t);
    return {
      tenant: { id: t.id, name: t.name, allowedEmailDomains: t.allowedEmailDomains },
      aiConfig: t.aiConfig,
      quotas: t.quotas,
      providers: AI_PROVIDERS.map((id) => ({ id, configured: Boolean(providerFor(deps, id)), allowed: controls.allowedProviders.includes(id) })),
      limits: { monthlyCapUsd: controls.monthlyCapUsd, models: allowedModelIds(controls) },
    };
  });

  app.put('/api/admin/ai-config', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const input = parseBody(AiConfigSchema, req.body);
    const t = await getTenant(deps, m.tenantId);
    const controls = controlsOf(t);
    // Prices and the list of providers belong to the platform owner.
    const body = { ...input, pricing: t.aiConfig.pricing, modelPrices: t.aiConfig.modelPrices };
    const choices: [string, AiChoice | null][] = [
      ['model', { provider: body.provider, model: body.model }],
      ['assessmentModel', { provider: body.assessmentProvider, model: body.assessmentModel }],
      ['fallback', body.fallback],
      ['assessmentFallback', body.assessmentFallback],
    ];
    const denied = [
      ...choices.filter(([, x]) => x && !isAllowed(controls, x)).map(([path, x]) => ({ path, message: `${x!.model} is not allowed for this school` })),
      ...body.enabledProviders.filter((id) => !controls.allowedProviders.includes(id)).map((id) => ({ path: 'enabledProviders', message: `${id} is not allowed for this school` })),
    ];
    if (denied.length) throw new ApiError('VALIDATION', 'Invalid request', denied);
    const chosen = [body.provider, body.assessmentProvider, body.fallback?.provider, body.assessmentFallback?.provider];
    const missing = chosen.find((id) => id && !providerFor(deps, id));
    if (missing) throw new ApiError('VALIDATION', 'Invalid request', [{ path: 'provider', message: `${missing} has no API key on the server` }]);
    await p.tenant(m.tenantId).update({ aiConfig: body });
    await audit(deps, m, m.tenantId, 'settings.ai_config', m.tenantId, body as unknown as Record<string, unknown>);
    return { aiConfig: body };
  });

  app.put('/api/admin/quotas', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const body = parseBody(QuotaConfigSchema, req.body);
    const cap = controlsOf(await getTenant(deps, m.tenantId)).monthlyCapUsd;
    if (body.monthlyBudgetUsd > cap) throw overCap(cap);
    await p.tenant(m.tenantId).update({ quotas: body });
    await audit(deps, m, m.tenantId, 'settings.quotas', m.tenantId, body);
    return { quotas: body };
  });

  app.put('/api/admin/school', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const body = parseBody(z.object({ name: z.string().trim().min(2).max(200), allowedEmailDomains: z.array(z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/)).max(10) }), req.body);
    await p.tenant(m.tenantId).update(body);
    await audit(deps, m, m.tenantId, 'settings.school', m.tenantId, body);
    return body;
  });

  app.post('/api/admin/health/ai', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const t = await getTenant(deps, m.tenantId);
    const body = parseBody(z.object({ provider: z.enum(AI_PROVIDERS).optional(), model: z.string().min(3).max(100).optional() }), req.body ?? {});
    const provider = body.provider ?? t.aiConfig.provider;
    const model = body.model ?? t.aiConfig.model;
    if (!isAllowed(controlsOf(t), { provider, model })) throw new ApiError('FORBIDDEN', `${model} is not allowed for this school`);
    assertBudget(t, await monthCost(deps, m.tenantId));
    const ai = providerFor(deps, provider);
    if (!ai) return { ok: false, provider, model, error: 'NOT_CONFIGURED', latencyMs: 0 };
    const started = Date.now();
    const base = { kind: 'ping' as const, uid: m.uid, sessionId: null, courseId: null, provider: ai.name, model };
    try {
      const r = await withTimeout((signal) => ai.ping(model, signal), deps.config.aiTimeoutMs);
      const latencyMs = Date.now() - started;
      const { parts: _parts, ...tokens } = r.usage;
      await recordUsage(deps, t, { ...base, ...tokens, ok: true, latencyMs });
      return { ok: true, provider: ai.name, model, reply: r.text, latencyMs, usage: tokens, stt: deps.stt.name, tts: deps.tts.name };
    } catch (e) {
      const errorCode = classifyAiError(e);
      req.log.error(`AI ping failed: ${ai.name} ${model} ${errorCode}: ${safeErrorText(e)}`);
      await recordUsage(deps, t, { ...base, ok: false, errorCode, latencyMs: Date.now() - started });
      // Only the kind of error: provider messages can contain part of the API key.
      return { ok: false, provider: ai.name, model, error: errorCode, latencyMs: Date.now() - started };
    }
  });

  /* ---------------- usage & reports ---------------- */
  const Day = z.string().regex(/^\d{8}$/).refine(isRealDay, 'Not a date');
  const Period = z.object({ month: z.string().regex(/^\d{4}(0[1-9]|1[0-2])$/).optional(), from: Day.optional(), to: Day.optional() });
  const UsageQuery = Period.extend({ provider: z.string().max(40).optional(), model: z.string().max(100).optional(), courseId: z.string().max(100).optional() });

  /** from + to, or a whole month (default: this month). */
  function period(q: z.infer<typeof Period>): { from: string; to: string } {
    if (!q.from || !q.to) return monthRange(q.month ?? monthKey(deps.now()));
    if (q.from > q.to || addDays(q.from, MAX_REPORT_DAYS) <= q.to) throw new ApiError('VALIDATION', `Choose a period of 1 to ${MAX_REPORT_DAYS} days`);
    return { from: q.from, to: q.to };
  }

  app.get('/api/admin/usage', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const q = parseBody(UsageQuery, req.query);
    return usageReport(deps, await getTenant(deps, m.tenantId), { ...q, ...period(q) });
  });

  app.get('/api/admin/ai-compare', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const { from, to } = period(parseBody(Period, req.query));
    return compareEstimate(deps, await getTenant(deps, m.tenantId), from, to);
  });

  /* ---- measured comparison: calls the AIs for real, at most BENCHMARK_CAP_USD per run ---- */
  app.get('/api/admin/ai-benchmarks', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const t = await getTenant(deps, m.tenantId);
    return { options: benchmarkOptions(deps, t), runs: await listBenchmarks(deps, t) };
  });

  app.post('/api/admin/ai-benchmarks', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const body = parseBody(z.object({ models: z.array(AiChoiceSchema).max(10), confirmedUsd: z.number().min(0) }), req.body);
    const t = await getTenant(deps, m.tenantId);
    const run = await startBenchmark(deps, m, t, body.models, body.confirmedUsd);
    await audit(deps, m, m.tenantId, 'ai_benchmark.start', run.id, { models: run.models.map((x) => x.model), estimateUsd: run.estimateUsd, capUsd: run.capUsd });
    return { run: runView(run, t) };
  });

  app.post('/api/admin/ai-benchmarks/:id/step', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const t = await getTenant(deps, m.tenantId);
    return { run: runView(await stepBenchmark(deps, m, t, (req.params as { id: string }).id), t) };
  });

  app.post('/api/admin/ai-benchmarks/:id/cancel', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const t = await getTenant(deps, m.tenantId);
    const run = await cancelBenchmark(deps, m.tenantId, (req.params as { id: string }).id);
    await audit(deps, m, m.tenantId, 'ai_benchmark.cancel', run.id, { spentUsd: run.spentUsd });
    return { run: runView(run, t) };
  });

  app.get('/api/admin/ai-benchmarks/:id/csv', async (req, reply) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const run = await getBenchmark(deps, m.tenantId, (req.params as { id: string }).id);
    await audit(deps, m, m.tenantId, 'export.ai_benchmark', run.id, {});
    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="ai-comparison-${run.createdAt.slice(0, 10)}.csv"`)
      .send(
        toCsv(
          ['sample', 'provider', 'model', 'status', 'error_code', 'input_tokens', 'output_tokens', 'cost_usd', 'latency_ms', 'expected_objectives', 'credited_objectives', 'score_percent'],
          Object.values(run.results).map((r) => [r.sample, r.provider, r.model, r.ok ? 'ok' : 'failed', r.errorCode ?? '', r.inputTokens, r.outputTokens, r.costUsd.toFixed(6), r.latencyMs, r.expected.join(' '), r.credited.join(' '), r.score ?? '']),
        ),
      );
  });

  app.get('/api/admin/usage.csv', async (req, reply) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const q = parseBody(UsageQuery, req.query);
    const { from, to } = period(q);
    const snap = await p.usageLogs(m.tenantId).where('day', '>=', from).where('day', '<=', to).limit(LOG_LIMIT).get();
    const rows = snap.docs
      .map((d) => d.data() as StoredLog)
      .filter((u) => (!q.provider || providerOf(u) === q.provider) && (!q.model || u.model === q.model) && (!q.courseId || u.courseId === q.courseId))
      .sort((a, b) => a.at.localeCompare(b.at))
      .map((u) => [
        u.at, u.kind, u.uid, u.courseId ?? '', u.sessionId ?? '', providerOf(u), u.model ?? '', u.inputTokens ?? 0, u.cachedInputTokens ?? 0, u.outputTokens ?? 0, u.sttSeconds ?? 0, u.ttsChars ?? 0,
        u.unitPrice?.input ?? '', u.unitPrice?.output ?? '', Number(u.costUsd ?? 0).toFixed(6), recalculated(u).toFixed(6), u.attempt ?? '', u.fallback ? 'yes' : '', u.latencyMs ?? '', u.ok ? 'ok' : 'failed', u.errorCode ?? '',
      ]);
    await audit(deps, m, m.tenantId, 'export.usage', `${from}-${to}`, { rows: rows.length, truncated: snap.size >= LOG_LIMIT });
    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="usage-${from}-${to}.csv"`)
      .send(
        toCsv(
          ['at', 'kind', 'uid', 'course_id', 'session_id', 'provider', 'model', 'input_tokens', 'cached_input_tokens', 'output_tokens', 'stt_seconds', 'tts_chars', 'unit_price_input', 'unit_price_output', 'cost_usd', 'cost_recalculated_usd', 'attempt', 'fallback', 'latency_ms', 'status', 'error_code'],
          rows,
        ),
      );
  });

  app.get('/api/admin/audit-logs', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const snap = await p.auditLogs(m.tenantId).orderBy('at', 'desc').limit(200).get();
    return { logs: snap.docs.map((d) => ({ id: d.id, ...d.data() })) };
  });

  app.get('/api/admin/reports/overview', async (req) => {
    const m = requireTenantMember(req.authUser, [...ADMIN]);
    const [users, sessions, assessments] = await Promise.all([
      p.users(m.tenantId).count().get(),
      p.sessions(m.tenantId).count().get(),
      p.assessments(m.tenantId).orderBy('createdAt', 'desc').limit(500).get(),
    ]);
    const list = assessments.docs.map((d) => d.data() as { missionId: string; finalPercent: number; missionCompleted: boolean; teacherReview: unknown });
    const byMission: Record<string, { sessions: number; completed: number; avgPercent: number }> = {};
    for (const a of list) {
      const b = (byMission[a.missionId] ??= { sessions: 0, completed: 0, avgPercent: 0 });
      b.avgPercent = (b.avgPercent * b.sessions + a.finalPercent) / (b.sessions + 1);
      b.sessions++;
      if (a.missionCompleted) b.completed++;
    }
    return {
      users: users.data().count,
      sessions: sessions.data().count,
      recentAssessments: list.length,
      reviewed: list.filter((a) => a.teacherReview).length,
      byMission,
    };
  });
}
