import { controlsOf, defaultModel, type AiChoice, type AiProviderId, type TenantDoc } from '@ecs/shared';
import type { Deps } from '../deps.js';
import { recordUsage } from '../quota.js';
import { withRetry } from '../services/retry.js';
import { AiOutputError, classifyAiError, safeErrorText, type AiErrorCode } from './errors.js';
import type { AiProvider, AiResult, Usage } from './types.js';

export function providerFor(deps: Deps, id: AiProviderId): AiProvider | undefined {
  return id === 'vertex' ? deps.ai : deps.extraAi[id];
}

/**
 * AIs to try, in order. Providers without a key or not enabled by the school are left out.
 * Conversation always ends with Gemini so a removed key cannot stop the game; grading never
 * switches to an AI the school did not choose.
 */
export function aiTargets(deps: Deps, tenant: TenantDoc, kind: 'converse' | 'assess'): AiChoice[] {
  const c = tenant.aiConfig;
  const wanted: (AiChoice | null)[] =
    kind === 'converse' ? [{ provider: c.provider, model: c.model }, c.fallback] : [{ provider: c.assessmentProvider, model: c.assessmentModel }, c.assessmentFallback];
  const usable = wanted.filter((t): t is AiChoice => t !== null && c.enabledProviders.includes(t.provider) && providerFor(deps, t.provider) !== undefined);
  if (kind === 'converse' && usable.length === 0) usable.push({ provider: 'vertex', model: defaultModel(controlsOf(tenant)) });
  return usable.filter((t, i) => usable.findIndex((x) => x.provider === t.provider && x.model === t.model) === i);
}

/* Circuit breaker: after 3 failures in a row a provider is skipped for 5 minutes (per API instance). */
const BREAKER_FAILURES = 3;
const BREAKER_OPEN_MS = 5 * 60_000;
/** A bad or refused answer says nothing about the provider's health. */
const NOT_HEALTH: ReadonlySet<AiErrorCode> = new Set(['BAD_OUTPUT', 'REFUSED', 'BAD_REQUEST']);

export class CircuitBreaker {
  private readonly state = new Map<string, { failures: number; openUntil: number }>();
  constructor(private readonly now: () => number) {}

  isOpen(id: string): boolean {
    return (this.state.get(id)?.openUntil ?? 0) > this.now();
  }
  success(id: string): void {
    this.state.delete(id);
  }
  failure(id: string, code: AiErrorCode): void {
    if (NOT_HEALTH.has(code)) return;
    const s = this.state.get(id) ?? { failures: 0, openUntil: 0 };
    s.failures += 1;
    if (s.failures >= BREAKER_FAILURES) s.openUntil = this.now() + BREAKER_OPEN_MS;
    this.state.set(id, s);
  }
}

export interface AiCallMeta {
  kind: 'converse' | 'assess';
  uid: string;
  sessionId: string | null;
  courseId: string | null;
}

export interface AiCallResult<T> {
  output: T;
  provider: string;
  model: string;
  fallback: boolean;
}

/**
 * Calls the school's main AI and, when it fails, the fallback AI. Every attempt is written to the usage log.
 * With a fallback the main AI gets one attempt only: the wait never exceeds one timeout per AI.
 * Throws the last error when every AI failed.
 */
export async function callAi<T>(
  deps: Deps,
  tenant: TenantDoc,
  meta: AiCallMeta,
  timeoutMs: number,
  run: (ai: AiProvider, model: string, signal: AbortSignal) => Promise<AiResult<T>>,
): Promise<AiCallResult<T>> {
  const all = aiTargets(deps, tenant, meta.kind);
  if (all.length === 0) throw new AiOutputError('No AI is configured for this task', undefined);
  const healthy = all.filter((t) => !deps.breaker.isOpen(t.provider));
  // When every AI is in trouble, trying is still better than giving up.
  const targets = healthy.length > 0 ? healthy : all;
  const writes: Promise<void>[] = [];
  const log = (t: AiChoice, name: string, fallback: boolean, attempt: number, started: number, usage: Usage | undefined, r: { ok: true } | { ok: false; errorCode: AiErrorCode; gaveUp: boolean }) => {
    const common = { ...meta, provider: name, attempt, fallback, latencyMs: Date.now() - started, ...r };
    const parts = usage?.parts;
    if (!parts) {
      const { parts: _none, ...tokens } = usage ?? { inputTokens: 0, outputTokens: 0 };
      writes.push(recordUsage(deps, tenant, { ...common, model: t.model, ...tokens }));
      return;
    }
    // One call billed on several models: the last part answered, earlier ones are its declined attempts.
    parts.forEach((p, i) => writes.push(recordUsage(deps, tenant, i === parts.length - 1 ? { ...common, ...p } : { ...common, ...p, ok: false, errorCode: 'REFUSED', gaveUp: false })));
  };

  try {
    for (const [i, t] of targets.entries()) {
      const ai = providerFor(deps, t.provider)!;
      const last = i === targets.length - 1;
      const fallback = t !== all[0];
      let started = Date.now();
      let attempts = 0;
      try {
        const res = await withRetry(
          (signal) => {
            started = Date.now();
            attempts += 1;
            return run(ai, t.model, signal);
          },
          {
            retries: all.length > 1 ? 0 : deps.config.aiMaxRetries,
            timeoutMs,
            onFailure: (e, attempt, final) => {
              const code = classifyAiError(e);
              deps.breaker.failure(t.provider, code);
              console.error(`AI ${meta.kind} failed: ${ai.name} ${t.model} attempt ${attempt} ${code}: ${safeErrorText(e)}`);
              log(t, ai.name, fallback, attempt, started, e instanceof AiOutputError ? e.usage : undefined, { ok: false, errorCode: code, gaveUp: final && last });
            },
          },
        );
        deps.breaker.success(t.provider);
        log(t, ai.name, fallback, attempts, started, res.usage, { ok: true });
        return { output: res.output, provider: ai.name, model: res.servedModel ?? t.model, fallback };
      } catch (e) {
        if (last) throw e;
      }
    }
    throw new Error('unreachable');
  } finally {
    await Promise.all(writes);
  }
}
