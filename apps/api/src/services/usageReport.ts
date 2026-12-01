import { AI_MODELS, controlsOf, isAllowed, listPrice, tokenCost, type CourseDoc, type TenantDoc } from '@ecs/shared';
import type { AiErrorCode } from '../ai/errors.js';
import type { Deps } from '../deps.js';
import { paths } from '../paths.js';
import { dayKey, monthKey, priceFor, type UsageRecord } from '../quota.js';

export const LOG_LIMIT = 20_000;
export const MAX_REPORT_DAYS = 92;

export interface UsageFilter {
  from: string; // YYYYMMDD, Vietnam time, inclusive
  to: string;
  provider?: string;
  model?: string;
  courseId?: string;
}

/** One line per day + kind + provider + model + course. */
export interface UsageRow {
  day: string;
  kind: UsageRecord['kind'];
  provider: string;
  model: string;
  courseId: string | null;
  calls: number;
  failures: number;
  gaveUp: number;
  fallbacks: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  okInputTokens: number;
  okOutputTokens: number;
  sttSeconds: number;
  ttsChars: number;
  costUsd: number;
  /** costUsd, except for old entries recorded before prices were kept per model. */
  recalcUsd: number;
  errors: Partial<Record<AiErrorCode, number>>;
}

const NUMERIC = ['calls', 'failures', 'gaveUp', 'fallbacks', 'inputTokens', 'outputTokens', 'cachedInputTokens', 'okInputTokens', 'okOutputTokens', 'sttSeconds', 'ttsChars', 'costUsd', 'recalcUsd'] as const;
type Totals = Record<(typeof NUMERIC)[number], number>;
const zero = (): Totals => Object.fromEntries(NUMERIC.map((k) => [k, 0])) as Totals;
function add(t: Totals, r: Totals) {
  for (const k of NUMERIC) t[k] += r[k];
}

export type StoredLog = UsageRecord & { costUsd: number; day: string; at: string; unitPrice?: { input: number; output: number; cacheRead: number; cacheWrite: number } };

export const providerOf = (u: Pick<StoredLog, 'kind' | 'provider'>) => u.provider ?? (u.kind === 'stt' || u.kind === 'tts' ? 'google' : 'vertex');

/** Entries written before per-model prices have no unitPrice: price them again without changing the stored value. */
export function recalculated(u: StoredLog): number {
  if (u.unitPrice || !u.model) return u.costUsd;
  const price = listPrice(u.model, u.day);
  return price ? tokenCost(price, u) : u.costUsd;
}

function rowOfLog(u: StoredLog): UsageRow {
  return {
    day: u.day,
    kind: u.kind,
    provider: providerOf(u),
    model: u.model ?? '',
    courseId: u.courseId ?? null,
    calls: 1,
    failures: u.ok ? 0 : 1,
    gaveUp: u.gaveUp ? 1 : 0,
    fallbacks: u.ok && u.fallback ? 1 : 0,
    inputTokens: u.inputTokens ?? 0,
    outputTokens: u.outputTokens ?? 0,
    cachedInputTokens: u.cachedInputTokens ?? 0,
    okInputTokens: u.ok ? (u.inputTokens ?? 0) : 0,
    okOutputTokens: u.ok ? (u.outputTokens ?? 0) : 0,
    sttSeconds: u.sttSeconds ?? 0,
    ttsChars: u.ttsChars ?? 0,
    costUsd: u.costUsd ?? 0,
    recalcUsd: recalculated(u),
    errors: u.errorCode ? { [u.errorCode]: 1 } : {},
  };
}

/**
 * Rows for the period. Daily totals started with this version, so days up to and including the first
 * daily document (which may cover only part of that day) are read from the log entries instead.
 */
export async function usageRows(deps: Deps, tenantId: string, from: string, to: string): Promise<{ rows: UsageRow[]; truncated: boolean }> {
  const p = paths(deps.db);
  const first = await p.usageDaily(tenantId).orderBy('day').limit(1).get();
  const firstDay = first.empty ? '99999999' : (first.docs[0]!.data() as { day: string }).day;
  const rows: UsageRow[] = [];
  let truncated = false;
  if (from <= firstDay) {
    const logs = await p
      .usageLogs(tenantId)
      .where('day', '>=', from)
      .where('day', '<=', to < firstDay ? to : firstDay)
      .limit(LOG_LIMIT)
      .get();
    truncated = logs.size >= LOG_LIMIT;
    for (const d of logs.docs) rows.push(rowOfLog(d.data() as StoredLog));
  }
  if (to > firstDay) {
    const after = from > firstDay ? prevDay(from) : firstDay;
    const logsAfter = p.usageLogs(tenantId).where('day', '>', after).where('day', '<=', to);
    const [days, count] = await Promise.all([p.usageDaily(tenantId).where('day', '>', after).where('day', '<=', to).get(), logsAfter.count().get()]);
    const docs = days.docs.map((d) => d.data() as { day: string; groups?: Record<string, Partial<UsageRow>> });
    // An older version of the API (a rollback, or a preview next to the live service) writes log entries but no
    // daily totals. Every entry adds one call to the totals, so a difference means entries are missing from them.
    const entries = count.data().count;
    const complete = docs.reduce((n, d) => n + Object.values(d.groups ?? {}).reduce((k, g) => k + (g.calls ?? 0), 0), 0) === entries;
    if (!complete && entries <= LOG_LIMIT) {
      for (const d of (await logsAfter.limit(LOG_LIMIT).get()).docs) rows.push(rowOfLog(d.data() as StoredLog));
      return { rows, truncated };
    }
    truncated = truncated || !complete;
    for (const doc of docs) {
      for (const g of Object.values(doc.groups ?? {})) {
        rows.push({ ...zero(), kind: 'converse', provider: 'unknown', model: '', courseId: null, errors: {}, ...g, recalcUsd: g.costUsd ?? 0, day: doc.day });
      }
    }
  }
  return { rows, truncated };
}

const asDate = (day: string) => new Date(`${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}T00:00:00+07:00`);
export const addDays = (day: string, n: number) => dayKey(new Date(asDate(day).getTime() + n * 86_400_000));
const prevDay = (day: string) => addDays(day, -1);

export function isRealDay(day: string): boolean {
  const d = asDate(day);
  return !Number.isNaN(d.getTime()) && dayKey(d) === day;
}

/** Last day of the month (YYYYMM). */
export function monthRange(month: string): { from: string; to: string } {
  const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(4, 6)), 0)).getUTCDate();
  return { from: `${month}01`, to: `${month}${String(last).padStart(2, '0')}` };
}

async function countSessions(deps: Deps, tenantId: string, f: UsageFilter): Promise<number> {
  let q = paths(deps.db)
    .sessions(tenantId)
    .where('startedAt', '>=', asDate(f.from).toISOString())
    .where('startedAt', '<', asDate(addDays(f.to, 1)).toISOString());
  if (f.courseId) q = q.where('courseId', '==', f.courseId);
  return (await q.count().get()).data().count;
}

/** Spending per user from the daily counters (all providers and courses: the filters do not apply). */
async function topUsers(deps: Deps, tenantId: string, from: string, to: string) {
  const p = paths(deps.db);
  const snap = await p.counters(tenantId).where('day', '>=', from).where('day', '<=', to).get();
  const by = new Map<string, { calls: number; costUsd: number }>();
  for (const d of snap.docs) {
    const c = d.data() as { uid?: string; aiCalls?: number; costUsd?: number };
    if (!c.uid) continue;
    const x = by.get(c.uid) ?? { calls: 0, costUsd: 0 };
    x.calls += c.aiCalls ?? 0;
    x.costUsd += c.costUsd ?? 0;
    by.set(c.uid, x);
  }
  const top = [...by].map(([uid, v]) => ({ uid, ...v })).sort((a, b) => b.costUsd - a.costUsd).slice(0, 20);
  if (top.length === 0) return [];
  const users = await deps.db.getAll(...top.map((t) => p.user(tenantId, t.uid)));
  return top.map((t, i) => ({ ...t, name: (users[i]!.data() as { displayName?: string } | undefined)?.displayName ?? t.uid }));
}

/** Providers whose latest call failed because of billing or a bad key. */
async function alerts(deps: Deps, tenantId: string) {
  const snap = await paths(deps.db).usageDaily(tenantId).orderBy('day', 'desc').limit(2).get();
  const health: Record<string, { lastOkAt?: string; lastErrorAt?: string; lastErrorCode?: AiErrorCode }> = {};
  for (const d of snap.docs.reverse()) {
    for (const [provider, h] of Object.entries((d.data() as { health?: typeof health }).health ?? {})) health[provider] = { ...health[provider], ...h };
  }
  return Object.entries(health)
    .filter(([, h]) => (h.lastErrorCode === 'BILLING' || h.lastErrorCode === 'AUTH') && (h.lastErrorAt ?? '') > (h.lastOkAt ?? ''))
    .map(([provider, h]) => ({ provider, code: h.lastErrorCode!, at: h.lastErrorAt! }));
}

const isLlm = (r: Pick<UsageRow, 'kind'>) => r.kind !== 'stt' && r.kind !== 'tts';

export async function usageReport(deps: Deps, tenant: TenantDoc, f: UsageFilter) {
  const p = paths(deps.db);
  const [{ rows: all, truncated }, sessions, users, alertList, monthSnap, courses] = await Promise.all([
    usageRows(deps, tenant.id, f.from, f.to),
    countSessions(deps, tenant.id, f),
    topUsers(deps, tenant.id, f.from, f.to),
    alerts(deps, tenant.id),
    p.counter(tenant.id, `t_${monthKey(deps.now())}`).get(),
    p.courses(tenant.id).get(),
  ]);
  const rows = all.filter((r) => (!f.provider || r.provider === f.provider) && (!f.model || r.model === f.model) && (!f.courseId || r.courseId === f.courseId));

  const totals = zero();
  const byKind: Record<string, Totals> = {};
  const byDay: Record<string, { calls: number; costUsd: number }> = {};
  const byModel = new Map<string, { provider: string; model: string } & Totals>();
  const byCourse = new Map<string, Totals>();
  const errors: Partial<Record<AiErrorCode, number>> = {};
  let llmUsd = 0, sttUsd = 0, ttsUsd = 0, llmCalls = 0, llmFailures = 0;
  // A game = what students' play cost: admin connection tests and comparison runs are left out.
  let gameUsd = 0;
  for (const r of rows) {
    add(totals, r);
    add((byKind[r.kind] ??= zero()), r);
    const day = (byDay[r.day] ??= { calls: 0, costUsd: 0 });
    day.calls += r.calls;
    day.costUsd += r.recalcUsd;
    if (isLlm(r)) {
      llmUsd += r.recalcUsd;
      llmCalls += r.calls;
      llmFailures += r.failures;
      const key = `${r.provider}~${r.model}`;
      const m = byModel.get(key) ?? { provider: r.provider, model: r.model, ...zero() };
      add(m, r);
      byModel.set(key, m);
    } else if (r.kind === 'stt') sttUsd += r.recalcUsd;
    else ttsUsd += r.recalcUsd;
    if (r.sttSeconds || r.ttsChars || r.kind === 'converse' || r.kind === 'assess') gameUsd += r.recalcUsd;
    const c = byCourse.get(r.courseId ?? '') ?? zero();
    add(c, r);
    byCourse.set(r.courseId ?? '', c);
    for (const [code, n] of Object.entries(r.errors)) errors[code as AiErrorCode] = (errors[code as AiErrorCode] ?? 0) + (n ?? 0);
  }
  const courseNames = new Map(courses.docs.map((d) => [d.id, (d.data() as { code: string }).code]));
  const monthCost = ((monthSnap.data() ?? {}) as { costUsd?: number }).costUsd ?? 0;
  const capUsd = controlsOf(tenant).monthlyCapUsd;
  // The school's own budget; without one, the owner's limit is the budget.
  const budget = tenant.quotas.monthlyBudgetUsd || capUsd;
  const uniq = (xs: string[]) => [...new Set(xs.filter(Boolean))].sort();
  return {
    from: f.from,
    to: f.to,
    entries: totals.calls,
    truncated,
    totals: { ...totals, llmUsd, sttUsd, ttsUsd, llmCalls, llmFailures },
    sessions,
    // Only meaningful for the whole period: one game can use several AIs.
    costPerSession: sessions > 0 && !f.provider && !f.model ? gameUsd / sessions : null,
    byKind,
    byDay,
    byModel: [...byModel.values()].sort((a, b) => b.recalcUsd - a.recalcUsd),
    byCourse: [...byCourse].map(([id, t]) => ({ courseId: id, code: courseNames.get(id) ?? '', ...t })).sort((a, b) => b.recalcUsd - a.recalcUsd),
    errors,
    topUsers: users,
    alerts: alertList,
    options: {
      providers: uniq(all.map((r) => r.provider)),
      models: uniq(all.map((r) => r.model)),
      courses: [...courseNames].map(([id, code]) => ({ id, code })).sort((a, b) => a.code.localeCompare(b.code)),
    },
    usdToVnd: tenant.aiConfig.usdToVnd,
    budget: { month: monthKey(deps.now()), usedUsd: monthCost, monthlyBudgetUsd: budget, capUsd, usedRatio: budget > 0 ? monthCost / budget : 1, warnRatio: tenant.quotas.warnRatio, policy: tenant.quotas.onBudgetExceeded },
  };
}

/** "What if": the tokens students really used, priced for every model in the catalogue. Costs nothing. */
export async function compareEstimate(deps: Deps, tenant: TenantDoc, from: string, to: string) {
  const [{ rows, truncated }, sessions] = await Promise.all([usageRows(deps, tenant.id, from, to), countSessions(deps, tenant.id, { from, to })]);
  const sample = { calls: 0, inputTokens: 0, outputTokens: 0 };
  const actual = new Map<string, { provider: string; model: string; calls: number; failures: number; inputTokens: number; outputTokens: number; costUsd: number }>();
  for (const r of rows) {
    if (r.kind !== 'converse' && r.kind !== 'assess') continue;
    sample.calls += r.calls - r.failures;
    sample.inputTokens += r.okInputTokens;
    sample.outputTokens += r.okOutputTokens;
    const key = `${r.provider}~${r.model}`;
    const a = actual.get(key) ?? { provider: r.provider, model: r.model, calls: 0, failures: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
    a.calls += r.calls;
    a.failures += r.failures;
    a.inputTokens += r.inputTokens;
    a.outputTokens += r.outputTokens;
    a.costUsd += r.recalcUsd;
    actual.set(key, a);
  }
  const c = tenant.aiConfig;
  const day = dayKey(deps.now());
  const estimates = AI_MODELS.filter((m) => m.status !== 'retired')
    .map((m) => {
      const price = priceFor(c.pricing, m.id, day, c.modelPrices);
      const costUsd = tokenCost(price, { inputTokens: sample.inputTokens, outputTokens: sample.outputTokens });
      // A price change that is already announced (e.g. an introductory price that ends).
      const next = m.prices.filter((x) => x.from > day).sort((a, b) => a.from.localeCompare(b.from))[0];
      return {
        provider: m.provider,
        model: m.id,
        label: m.label,
        status: m.status,
        price: { input: price.input, output: price.output },
        custom: Boolean(c.modelPrices[m.id]),
        nextPrice: next && !c.modelPrices[m.id] ? { from: next.from, input: next.input, output: next.output } : null,
        costUsd,
        costPerSession: sessions > 0 ? costUsd / sessions : null,
        current: m.id === c.model,
        allowed: isAllowed(controlsOf(tenant), { provider: m.provider, model: m.id }),
        sourceUrl: m.sourceUrl,
      };
    })
    .sort((a, b) => a.costUsd - b.costUsd || a.price.input - b.price.input);
  return { from, to, truncated, sessions, sample, estimates, actual: [...actual.values()].sort((a, b) => b.costUsd - a.costUsd), usdToVnd: c.usdToVnd };
}

const prevMonth = (m: string, n: number) => {
  const d = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(4, 6)) - 1 - n, 1));
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};

function split(rows: UsageRow[]) {
  const s = { calls: 0, failures: 0, gaveUp: 0, llmUsd: 0, sttUsd: 0, ttsUsd: 0, gameUsd: 0, inputTokens: 0, outputTokens: 0 };
  for (const r of rows) {
    s.calls += r.calls;
    s.failures += r.failures;
    s.gaveUp += r.gaveUp;
    s.inputTokens += r.inputTokens;
    s.outputTokens += r.outputTokens;
    if (r.kind === 'stt') s.sttUsd += r.recalcUsd;
    else if (r.kind === 'tts') s.ttsUsd += r.recalcUsd;
    else s.llmUsd += r.recalcUsd;
    if (r.kind !== 'ping' && r.kind !== 'benchmark') s.gameUsd += r.recalcUsd;
  }
  return s;
}

/** One school's month for the platform owner: totals only, nothing about students or their work. */
export async function schoolMonth(deps: Deps, tenant: TenantDoc, month: string) {
  const { from, to } = monthRange(month);
  const months = [5, 4, 3, 2, 1, 0].map((n) => prevMonth(month, n));
  const p = paths(deps.db);
  const [{ rows, truncated }, sessions, alertList, counters] = await Promise.all([
    usageRows(deps, tenant.id, from, to),
    countSessions(deps, tenant.id, { from, to }),
    alerts(deps, tenant.id),
    deps.db.getAll(...months.map((m) => p.counter(tenant.id, `t_${m}`))),
  ]);
  const { gameUsd, ...s } = split(rows);
  const byProvider: Record<string, number> = {};
  for (const r of rows) byProvider[r.provider] = (byProvider[r.provider] ?? 0) + r.recalcUsd;
  const counted = counters.map((c) => (c.data() as { costUsd?: number } | undefined)?.costUsd ?? 0);
  return {
    ...s,
    totalUsd: s.llmUsd + s.sttUsd + s.ttsUsd,
    /** What the limit is checked against; differs from totalUsd for months recorded with older prices. */
    countedUsd: counted[counted.length - 1]!,
    byProvider,
    sessions,
    costPerSession: sessions > 0 ? gameUsd / sessions : null,
    alerts: alertList,
    truncated,
    history: months.map((m, i) => ({ month: m, costUsd: counted[i]! })),
  };
}

/** One class's month for its teacher: totals only. */
export async function courseMonth(deps: Deps, tenant: TenantDoc, course: CourseDoc, month: string) {
  const { from, to } = monthRange(month);
  const [{ rows, truncated }, sessions, counter] = await Promise.all([
    usageRows(deps, tenant.id, from, to),
    countSessions(deps, tenant.id, { from, to, courseId: course.id }),
    paths(deps.db).counter(tenant.id, `c_${course.id}_${month}`).get(),
  ]);
  const { gameUsd, ...s } = split(rows.filter((r) => r.courseId === course.id));
  return {
    month,
    ...s,
    totalUsd: s.llmUsd + s.sttUsd + s.ttsUsd,
    countedUsd: (counter.data() as { costUsd?: number } | undefined)?.costUsd ?? 0,
    budgetUsd: course.monthlyBudgetUsd,
    blocks: tenant.quotas.onBudgetExceeded === 'block',
    sessions,
    costPerSession: sessions > 0 ? gameUsd / sessions : null,
    usdToVnd: tenant.aiConfig.usdToVnd,
    truncated,
  };
}
