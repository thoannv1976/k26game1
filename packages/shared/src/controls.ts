/**
 * Limits the platform owner sets for a school. The owner pays the AI bill, so a school admin can only
 * stay below these limits: they are stored next to the school's own settings and no school route writes them.
 */
import { z } from 'zod';
import { AI_MODELS, AI_PROVIDERS, findModel, type AiProviderId } from './aiCatalog.js';
import { DEFAULT_AI_CONFIG, type AiChoice, type AiConfig, type QuotaConfig, type TenantDoc } from './schemas.js';

// Prices of zero are refused: usage would be recorded as free and the limit would never be reached.
const Price = z.number().gt(0).max(10_000);
const TokenPriceSchema = z.object({ input: Price, output: Price, cacheRead: Price, cacheWrite: Price });

export const PlatformControlsSchema = z
  .object({
    /** Hard monthly limit in USD. AI and speech stop when it is reached, whatever the school's policy. 0 = no AI. */
    monthlyCapUsd: z.number().min(0).max(100_000),
    /** Google is always allowed: the game cannot run without it. */
    allowedProviders: z.array(z.enum(AI_PROVIDERS)).min(1).max(AI_PROVIDERS.length),
    /** null = every current model of the allowed providers. */
    allowedModels: z.array(z.string().max(100)).max(50).nullable(),
    /** Speech prices, plus the token price used for models that are not in the catalogue. */
    pricing: z.object({ inputTokensPer1M: Price, outputTokensPer1M: Price, sttPerMinute: Price, ttsPer1MChars: Price }),
    /** Prices that differ from the list (USD per 1M tokens), by model id. */
    modelPrices: z.record(z.string().max(100), TokenPriceSchema),
  })
  .superRefine((c, ctx) => {
    if (!c.allowedProviders.includes('vertex')) ctx.addIssue({ code: 'custom', path: ['allowedProviders'], message: 'Google Gemini cannot be turned off' });
    for (const id of Object.keys(c.modelPrices)) if (!findModel(id)) ctx.addIssue({ code: 'custom', path: ['modelPrices', id], message: `Unknown model ${id}` });
    if (!c.allowedModels) return;
    for (const id of c.allowedModels) {
      const m = findModel(id);
      if (!m || m.status === 'retired') ctx.addIssue({ code: 'custom', path: ['allowedModels'], message: `${id} is not available` });
    }
    if (!c.allowedModels.some((id) => findModel(id)?.provider === 'vertex')) ctx.addIssue({ code: 'custom', path: ['allowedModels'], message: 'Keep at least one Gemini model' });
  });
export type PlatformControls = z.infer<typeof PlatformControlsSchema>;

export const DEFAULT_CONTROLS: PlatformControls = {
  monthlyCapUsd: 100,
  allowedProviders: ['vertex'],
  allowedModels: null,
  pricing: DEFAULT_AI_CONFIG.pricing,
  modelPrices: {},
};

export const controlsOf = (t: Pick<TenantDoc, 'controls'>): PlatformControls => ({ ...DEFAULT_CONTROLS, ...(t.controls ?? {}) });

/** Models outside the catalogue have no reliable price, so schools cannot use them. */
export function isAllowed(c: PlatformControls, choice: AiChoice): boolean {
  const m = findModel(choice.model);
  return m !== undefined && m.provider === choice.provider && m.status !== 'retired' && c.allowedProviders.includes(choice.provider) && (c.allowedModels === null || c.allowedModels.includes(choice.model));
}

export const allowedModelIds = (c: PlatformControls) => AI_MODELS.filter((m) => isAllowed(c, { provider: m.provider, model: m.id })).map((m) => m.id);

/** The Gemini model used when a school's choice is not (or no longer) allowed. */
export function defaultModel(c: PlatformControls): string {
  if (isAllowed(c, { provider: 'vertex', model: DEFAULT_AI_CONFIG.model })) return DEFAULT_AI_CONFIG.model;
  return AI_MODELS.find((m) => m.provider === 'vertex' && isAllowed(c, { provider: 'vertex', model: m.id }))?.id ?? DEFAULT_AI_CONFIG.model;
}

/** The school's AI settings as they apply within the limits. The stored settings are not changed. */
export function fitAiConfig(a: AiConfig, c: PlatformControls): AiConfig {
  const fit = (choice: AiChoice): AiChoice => (isAllowed(c, choice) ? choice : { provider: 'vertex', model: defaultModel(c) });
  const keep = (choice: AiChoice | null) => (choice && isAllowed(c, choice) ? choice : null);
  const main = fit({ provider: a.provider, model: a.model });
  const grading = fit({ provider: a.assessmentProvider, model: a.assessmentModel });
  const enabled = new Set<AiProviderId>([...a.enabledProviders.filter((p) => c.allowedProviders.includes(p)), main.provider, grading.provider]);
  return {
    ...a,
    ...main,
    assessmentProvider: grading.provider,
    assessmentModel: grading.model,
    fallback: keep(a.fallback),
    assessmentFallback: keep(a.assessmentFallback),
    enabledProviders: AI_PROVIDERS.filter((p) => enabled.has(p)),
    pricing: c.pricing,
    modelPrices: c.modelPrices,
  };
}

/** Choices of the school that the limits replace or drop. */
export function blockedChoices(a: AiConfig, c: PlatformControls): AiChoice[] {
  const all = [{ provider: a.provider, model: a.model }, { provider: a.assessmentProvider, model: a.assessmentModel }, a.fallback, a.assessmentFallback];
  const bad = all.filter((x): x is AiChoice => x !== null && !isAllowed(c, x));
  return bad.filter((x, i) => bad.findIndex((y) => y.model === x.model && y.provider === x.provider) === i);
}

/** A school budget above the limit counts as the limit; 0 still means "no budget of its own". */
export const fitQuotas = (q: QuotaConfig, c: PlatformControls): QuotaConfig => ({ ...q, monthlyBudgetUsd: Math.min(q.monthlyBudgetUsd, c.monthlyCapUsd) });

/** The figure at which AI stops: the owner's limit, or the school's own budget if it blocks earlier. */
export function spendingLimit(q: QuotaConfig, c: PlatformControls): number {
  return q.monthlyBudgetUsd > 0 && q.onBudgetExceeded === 'block' ? Math.min(q.monthlyBudgetUsd, c.monthlyCapUsd) : c.monthlyCapUsd;
}
