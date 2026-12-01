import type { FastifyInstance } from 'fastify';
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import { AI_PROVIDERS, DEFAULT_AI_CONFIG, DEFAULT_CONTROLS, DEFAULT_QUOTAS, PlatformControlsSchema, blockedChoices, controlsOf, spendingLimit, toCsv, type TenantDoc, type UserDoc } from '@ecs/shared';
import { parseBody } from '../app.js';
import { isLtiUid, requireMember } from '../auth.js';
import type { Deps } from '../deps.js';
import { ApiError, notFound } from '../errors.js';
import { paths } from '../paths.js';
import { audit } from '../audit.js';
import { providerFor } from '../ai/router.js';
import { monthKey } from '../quota.js';
import { schoolMonth } from '../services/usageReport.js';
import { getTenant, storedAiConfig } from '../tenants.js';
import { provisionUser } from '../services/users.js';
import { seedBuiltinMissions } from '../services/missions.js';

/**
 * Platform administration: create and manage schools (tenants).
 * Platform admins do NOT get access to learning data (sessions, assessments) by default.
 */
export async function platformRoutes(app: FastifyInstance, deps: Deps) {
  const p = paths(deps.db);

  app.get('/api/platform/tenants', async (req) => {
    requireMember(req.authUser, ['platform_admin']);
    const snap = await p.tenants().get();
    const tenants = await Promise.all(
      snap.docs.map(async (d) => {
        const t = d.data() as TenantDoc;
        const users = await p.users(t.id).count().get();
        return { id: t.id, name: t.name, active: t.active, allowedEmailDomains: t.allowedEmailDomains, monthlyCapUsd: controlsOf(t).monthlyCapUsd, users: users.data().count, createdAt: t.createdAt };
      }),
    );
    return { tenants };
  });

  app.post('/api/platform/tenants', async (req) => {
    const u = requireMember(req.authUser, ['platform_admin']);
    const body = parseBody(
      z.object({
        id: z.string().regex(/^[a-z0-9-]{3,40}$/),
        name: z.string().trim().min(2).max(200),
        allowedEmailDomains: z.array(z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/)).max(10).default([]),
        adminEmail: z.email(),
        adminName: z.string().trim().min(1).max(120),
        seedMissions: z.boolean().default(true),
      }),
      req.body,
    );
    const ref = p.tenant(body.id);
    if ((await ref.get()).exists) throw new ApiError('CONFLICT', 'A school with this id already exists');
    const tenant: TenantDoc = {
      id: body.id,
      name: body.name,
      allowedEmailDomains: body.allowedEmailDomains,
      quotas: DEFAULT_QUOTAS,
      aiConfig: DEFAULT_AI_CONFIG,
      controls: DEFAULT_CONTROLS,
      adminUids: [],
      active: true,
      createdAt: deps.now().toISOString(),
    };
    await ref.set(tenant);
    // Missions are seeded as drafts: teachers must review and approve them before students see them.
    if (body.seedMissions) await seedBuiltinMissions(deps, body.id);
    const admin = await provisionUser(deps, tenant, { email: body.adminEmail.toLowerCase(), displayName: body.adminName, role: 'school_admin', level: 'B1', courseIds: [] });
    await audit(deps, u, null, 'tenant.create', body.id, { adminEmail: body.adminEmail });
    return { tenant, admin: { uid: admin.uid, temporaryPassword: admin.password } };
  });

  app.patch('/api/platform/tenants/:id', async (req) => {
    const u = requireMember(req.authUser, ['platform_admin']);
    const id = (req.params as { id: string }).id;
    const body = parseBody(z.object({ name: z.string().trim().min(2).max(200).optional(), active: z.boolean().optional() }), req.body);
    const ref = p.tenant(id);
    const t = (await ref.get()).data() as TenantDoc | undefined;
    if (!t) throw notFound('School');
    const update: Record<string, unknown> = {};
    if (body.name) update.name = body.name;
    if (body.active !== undefined) update.active = body.active;
    await ref.update(update);
    await audit(deps, u, null, 'tenant.update', id, body);
    return { ok: true };
  });

  /* ---------------- cost: limits, administrators, report ---------------- */
  const Month = z.object({ month: z.string().regex(/^\d{4}(0[1-9]|1[0-2])$/).optional() });

  /** Teachers and administrators of a school (never students), with who really has admin rights in this game. */
  async function staffOf(t: TenantDoc) {
    const snap = await p.users(t.id).where('role', 'in', ['teacher', 'school_admin']).get();
    return snap.docs
      .map((d) => d.data() as UserDoc)
      .map((x) => {
        const listed = Boolean(t.adminUids?.includes(x.uid));
        return { uid: x.uid, displayName: x.displayName, email: x.email, lms: isLtiUid(x.uid), disabled: x.disabled, admin: !x.disabled && (listed || (x.role === 'school_admin' && !isLtiUid(x.uid))) };
      })
      .sort((a, b) => Number(b.admin) - Number(a.admin) || a.displayName.localeCompare(b.displayName));
  }

  async function costs(month: string) {
    const ids = (await p.tenants().get()).docs.map((d) => d.id).sort();
    return Promise.all(
      ids.map(async (id) => {
        const t = await getTenant(deps, id);
        const c = controlsOf(t);
        const [report, staff] = await Promise.all([schoolMonth(deps, t, month), staffOf(t)]);
        return { id, name: t.name, active: t.active, capUsd: c.monthlyCapUsd, schoolBudgetUsd: t.quotas.monthlyBudgetUsd, policy: t.quotas.onBudgetExceeded, limitUsd: spendingLimit(t.quotas, c), warnRatio: t.quotas.warnRatio, admins: staff.filter((x) => x.admin).length, ...report };
      }),
    );
  }

  app.get('/api/platform/costs', async (req) => {
    requireMember(req.authUser, ['platform_admin']);
    const month = parseBody(Month, req.query).month ?? monthKey(deps.now());
    const schools = await costs(month);
    return { month, currentMonth: monthKey(deps.now()), schools, totalUsd: schools.reduce((n, s) => n + s.totalUsd, 0), capUsd: schools.reduce((n, s) => n + s.capUsd, 0) };
  });

  app.get('/api/platform/costs.csv', async (req, reply) => {
    const u = requireMember(req.authUser, ['platform_admin']);
    const month = parseBody(Month, req.query).month ?? monthKey(deps.now());
    const schools = await costs(month);
    await audit(deps, u, null, 'export.costs', month, { schools: schools.length });
    const usd = (n: number) => n.toFixed(6);
    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="costs-${month}.csv"`)
      .send(
        toCsv(
          ['month', 'school', 'name', 'total_usd', 'llm_usd', 'stt_usd', 'tts_usd', 'counted_usd', 'limit_usd', 'cap_usd', 'calls', 'failures', 'input_tokens', 'output_tokens', 'sessions', 'admins'],
          schools.map((s) => [month, s.id, s.name, usd(s.totalUsd), usd(s.llmUsd), usd(s.sttUsd), usd(s.ttsUsd), usd(s.countedUsd), s.limitUsd, s.capUsd, s.calls, s.failures, s.inputTokens, s.outputTokens, s.sessions, s.admins]),
        ),
      );
  });

  app.get('/api/platform/tenants/:id/controls', async (req) => {
    requireMember(req.authUser, ['platform_admin']);
    const t = await getTenant(deps, (req.params as { id: string }).id);
    const raw = (await p.tenant(t.id).get()).data() as TenantDoc;
    const controls = controlsOf(t);
    return {
      id: t.id,
      name: t.name,
      controls,
      blocked: blockedChoices(storedAiConfig(deps, raw), controls),
      providers: AI_PROVIDERS.map((id) => ({ id, configured: Boolean(providerFor(deps, id)) })),
      staff: await staffOf(t),
    };
  });

  app.put('/api/platform/tenants/:id/controls', async (req) => {
    const u = requireMember(req.authUser, ['platform_admin']);
    const id = (req.params as { id: string }).id;
    const body = parseBody(PlatformControlsSchema, req.body);
    const ref = p.tenant(id);
    const t = (await ref.get()).data() as TenantDoc | undefined;
    if (!t) throw notFound('School');
    const before = controlsOf(t);
    await ref.update({ controls: body });
    // Also in the school's own log, so its administrators can see why a limit changed.
    for (const log of [null, id]) await audit(deps, u, log, 'tenant.controls', id, { before, after: body });
    return { controls: body, blocked: blockedChoices(storedAiConfig(deps, t), body) };
  });

  app.put('/api/platform/tenants/:id/admins', async (req) => {
    const u = requireMember(req.authUser, ['platform_admin']);
    const id = (req.params as { id: string }).id;
    const body = parseBody(z.object({ uid: z.string().regex(/^[^/]{1,128}$/), admin: z.boolean() }), req.body);
    const t = await getTenant(deps, id);
    const user = (await p.user(id, body.uid).get()).data() as UserDoc | undefined;
    if (!user) throw notFound('User');
    if (body.admin) {
      if (user.disabled) throw new ApiError('VALIDATION', 'This account is disabled');
      const account = await deps.auth.getUser(body.uid);
      if (account.customClaims?.tenantId !== id || !['teacher', 'school_admin'].includes(String(account.customClaims?.role))) {
        throw new ApiError('VALIDATION', 'Only a teacher of this school can become its administrator');
      }
      if ((t.adminUids ?? []).length >= 20) throw new ApiError('VALIDATION', 'At most 20 administrators per school');
    }
    const batch = deps.db.batch();
    batch.update(p.tenant(id), { adminUids: body.admin ? FieldValue.arrayUnion(body.uid) : FieldValue.arrayRemove(body.uid) });
    if (user.role !== 'student') batch.update(p.user(id, body.uid), { role: body.admin ? 'school_admin' : 'teacher' });
    await batch.commit();
    for (const log of [null, id]) await audit(deps, u, log, body.admin ? 'tenant.admin_add' : 'tenant.admin_remove', body.uid, {});
    return { staff: await staffOf(await getTenant(deps, id)) };
  });
}
