import { FieldValue, type Transaction } from 'firebase-admin/firestore';
import { controlsOf, listPrice, spendingLimit, tokenCost, type AiConfig, type Pricing, type TenantDoc, type TokenPrice } from '@ecs/shared';
import type { AiErrorCode } from './ai/errors.js';
import type { Deps } from './deps.js';
import { ApiError } from './errors.js';
import { paths } from './paths.js';

/** Days and months are counted in Vietnam time (UTC+7). */
const VN_OFFSET_MS = 7 * 3600 * 1000;
export function dayKey(d: Date): string {
  return new Date(d.getTime() + VN_OFFSET_MS).toISOString().slice(0, 10).replace(/-/g, '');
}
export function monthKey(d: Date): string {
  return dayKey(d).slice(0, 6);
}

export const counterIds = (uid: string, courseId: string | null, now: Date) => ({
  userDay: `u_${uid}_${dayKey(now)}`,
  tenantMonth: `t_${monthKey(now)}`,
  courseMonth: courseId ? `c_${courseId}_${monthKey(now)}` : null,
});

interface CounterData {
  aiCalls?: number;
  costUsd?: number;
  attempts?: Record<string, number>;
}

/** Stops when the month's cost has reached the owner's limit, or the school's own budget if that one blocks. */
export function assertBudget(tenant: TenantDoc, costUsd: number): void {
  if (costUsd >= spendingLimit(tenant.quotas, controlsOf(tenant))) throw new ApiError('BUDGET_EXCEEDED', 'The school AI budget for this month has been reached.');
}

export async function monthCost(deps: Deps, tenantId: string): Promise<number> {
  return ((await paths(deps.db).counter(tenantId, `t_${monthKey(deps.now())}`).get()).data() as CounterData | undefined)?.costUsd ?? 0;
}

export interface QuotaCheck {
  warning: boolean;
}

/**
 * Checks limits and reserves one AI call inside a transaction.
 * Must be called before any write in the transaction (Firestore requires reads first).
 */
export async function reserveAiCall(
  deps: Deps,
  tx: Transaction,
  tenant: TenantDoc,
  uid: string,
  courseId: string | null,
  courseBudget: number | null,
): Promise<{ check: QuotaCheck; commit: () => void }> {
  const p = paths(deps.db);
  const ids = counterIds(uid, courseId, deps.now());
  const userRef = p.counter(tenant.id, ids.userDay);
  const tenantRef = p.counter(tenant.id, ids.tenantMonth);
  const courseRef = ids.courseMonth ? p.counter(tenant.id, ids.courseMonth) : null;
  const [u, t, c] = await Promise.all([tx.get(userRef), tx.get(tenantRef), courseRef ? tx.get(courseRef) : Promise.resolve(null)]);
  const ud = (u.data() ?? {}) as CounterData;
  const td = (t.data() ?? {}) as CounterData;
  const cd = (c?.data() ?? {}) as CounterData;
  const q = tenant.quotas;

  const userCalls = ud.aiCalls ?? 0;
  if (userCalls >= q.aiCallsPerStudentPerDay) {
    throw new ApiError('QUOTA_EXCEEDED', `Daily AI limit reached (${q.aiCallsPerStudentPerDay} calls). Try again tomorrow.`);
  }
  const tenantCost = td.costUsd ?? 0;
  assertBudget(tenant, tenantCost);
  const courseCost = cd.costUsd ?? 0;
  if (courseRef && courseBudget && courseCost >= courseBudget && q.onBudgetExceeded === 'block') {
    throw new ApiError('BUDGET_EXCEEDED', 'The course AI budget for this month has been reached.');
  }
  const warning =
    userCalls + 1 >= q.aiCallsPerStudentPerDay * q.warnRatio ||
    tenantCost >= (q.monthlyBudgetUsd || controlsOf(tenant).monthlyCapUsd) * q.warnRatio ||
    Boolean(courseBudget && courseCost >= courseBudget * q.warnRatio);

  return {
    check: { warning },
    commit: () => {
      tx.set(userRef, { aiCalls: FieldValue.increment(1), uid, day: dayKey(deps.now()) }, { merge: true });
      tx.set(tenantRef, { aiCalls: FieldValue.increment(1), month: monthKey(deps.now()) }, { merge: true });
      if (courseRef) tx.set(courseRef, { aiCalls: FieldValue.increment(1), courseId, month: monthKey(deps.now()) }, { merge: true });
    },
  };
}

/** Checks/increments today's attempts for a mission (transaction; reads first). */
export async function reserveAttempt(deps: Deps, tx: Transaction, tenant: TenantDoc, uid: string, missionId: string) {
  const ref = paths(deps.db).counter(tenant.id, counterIds(uid, null, deps.now()).userDay);
  const snap = await tx.get(ref);
  const attempts = ((snap.data() ?? {}) as CounterData).attempts?.[missionId] ?? 0;
  if (attempts >= tenant.quotas.attemptsPerMissionPerDay) {
    throw new ApiError('ATTEMPT_LIMIT', `You can play this mission ${tenant.quotas.attemptsPerMissionPerDay} times per day.`);
  }
  return () => tx.set(ref, { attempts: { [missionId]: FieldValue.increment(1) }, uid, day: dayKey(deps.now()) }, { merge: true });
}

export interface UsageRecord {
  kind: 'converse' | 'assess' | 'stt' | 'tts' | 'ping' | 'benchmark';
  uid: string;
  sessionId: string | null;
  courseId: string | null;
  provider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  sttSeconds?: number;
  ttsChars?: number;
  ok: boolean;
  errorCode?: AiErrorCode;
  /** 1 = first try. */
  attempt?: number;
  /** Answered (or tried) by the fallback AI. */
  fallback?: boolean;
  /** Last attempt failed: the student got the scripted line, or no AI grade. */
  gaveUp?: boolean;
  latencyMs?: number;
}

/** The owner's price for the model, else the catalogue price on that day, else the owner's generic token price. */
export function priceFor(p: Pricing, model: string | undefined, day: string, overrides: AiConfig['modelPrices'] = {}): TokenPrice {
  const own: TokenPrice = { input: p.inputTokensPer1M, output: p.outputTokensPer1M, cacheRead: p.inputTokensPer1M, cacheWrite: p.inputTokensPer1M };
  return (model && (overrides[model] ?? listPrice(model, day))) || own;
}

export function estimateCost(p: Pricing, u: UsageRecord, day = dayKey(new Date()), overrides: AiConfig['modelPrices'] = {}): number {
  return (
    tokenCost(priceFor(p, u.model, day, overrides), u) +
    ((u.sttSeconds ?? 0) / 60) * p.sttPerMinute +
    ((u.ttsChars ?? 0) / 1e6) * p.ttsPer1MChars
  );
}

/**
 * Writes a usage log entry and adds its estimated cost to the counters.
 * Never throws: accounting must not break a student's turn. Await it – Cloud Run may stop the CPU
 * as soon as the response is sent, and an un-awaited write can be lost.
 */
export async function recordUsage(deps: Deps, tenant: TenantDoc, u: UsageRecord): Promise<void> {
  try {
    await writeUsage(deps, tenant, u);
  } catch (e) {
    console.error('usage log failed', e);
  }
}

async function writeUsage(deps: Deps, tenant: TenantDoc, u: UsageRecord): Promise<void> {
  const p = paths(deps.db);
  const now = deps.now();
  const { pricing, modelPrices } = tenant.aiConfig;
  const price = priceFor(pricing, u.model, dayKey(now), modelPrices);
  const cost = estimateCost(pricing, u, dayKey(now), modelPrices);
  const ids = counterIds(u.uid, u.courseId, now);
  const batch = deps.db.batch();
  batch.create(p.usageLogs(tenant.id).doc(), {
    ...u,
    costUsd: cost,
    // The price used is stored with the entry, so a later price change never rewrites history.
    ...(u.model ? { unitPrice: price } : {}),
    at: now.toISOString(),
    day: dayKey(now),
    month: monthKey(now),
  });
  const inc = {
    costUsd: FieldValue.increment(cost),
    inputTokens: FieldValue.increment(u.inputTokens ?? 0),
    outputTokens: FieldValue.increment(u.outputTokens ?? 0),
    sttSeconds: FieldValue.increment(u.sttSeconds ?? 0),
    ttsChars: FieldValue.increment(u.ttsChars ?? 0),
  };
  batch.set(p.counter(tenant.id, ids.userDay), { ...inc, uid: u.uid, day: dayKey(now) }, { merge: true });
  batch.set(p.counter(tenant.id, ids.tenantMonth), { ...inc, month: monthKey(now) }, { merge: true });
  if (ids.courseMonth) batch.set(p.counter(tenant.id, ids.courseMonth), { ...inc, courseId: u.courseId, month: monthKey(now) }, { merge: true });

  // Daily totals: reports do not have to read every log entry.
  const day = dayKey(now);
  const provider = u.provider ?? 'unknown';
  const model = u.model ?? '';
  const key = [u.kind, provider, model, u.courseId ?? ''].join('~');
  batch.set(
    p.usageDaily(tenant.id).doc(day),
    {
      day,
      groups: {
        [key]: {
          kind: u.kind,
          provider,
          model,
          courseId: u.courseId,
          calls: FieldValue.increment(1),
          failures: FieldValue.increment(u.ok ? 0 : 1),
          gaveUp: FieldValue.increment(u.gaveUp ? 1 : 0),
          fallbacks: FieldValue.increment(u.ok && u.fallback ? 1 : 0),
          ...inc,
          cachedInputTokens: FieldValue.increment(u.cachedInputTokens ?? 0),
          // A failed call that was billed counts in the cost, but not as a successful sample.
          okInputTokens: FieldValue.increment(u.ok ? (u.inputTokens ?? 0) : 0),
          okOutputTokens: FieldValue.increment(u.ok ? (u.outputTokens ?? 0) : 0),
          ...(u.errorCode ? { errors: { [u.errorCode]: FieldValue.increment(1) } } : {}),
        },
      },
      health: { [provider]: u.ok ? { lastOkAt: now.toISOString() } : { lastErrorAt: now.toISOString(), lastErrorCode: u.errorCode ?? 'UNKNOWN' } },
    },
    { merge: true },
  );
  await batch.commit();
}
