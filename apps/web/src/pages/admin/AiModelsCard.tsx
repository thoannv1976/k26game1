import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { AI_PROVIDERS, findModel, listPrice, modelsOf, type AiChoice, type AiConfig, type AiProviderId } from '@ecs/shared';
import { api } from '../../api/client';
import type { AdminSettings, AiHealth } from '../../api/types';
import { errorMessage } from '../../i18n/errors';
import { Alert, Badge, Button, Checkbox, Field, Input, Select } from '../../components/ui';
import { useToast } from '../../components/Toast';
import { ErrorCodeText, providerLabel } from './aiShared';

const SEP = '~';
const encode = (c: AiChoice) => `${c.provider}${SEP}${c.model}`;
const decode = (v: string): AiChoice => ({ provider: v.slice(0, v.indexOf(SEP)) as AiProviderId, model: v.slice(v.indexOf(SEP) + 1) });

function ModelSelect({ label, hint, value, usable, models, optional, onChange }: { label: string; hint?: string; value: AiChoice | null; usable: AiProviderId[]; models: string[]; optional?: string; onChange: (c: AiChoice | null) => void }) {
  return (
    <Field label={label} hint={hint}>
      {(id) => (
        <Select id={id} value={value ? encode(value) : ''} onChange={(e) => onChange(e.target.value ? decode(e.target.value) : null)}>
          {optional && <option value="">{optional}</option>}
          {/* A model outside the catalogue or a provider that is off stays visible, so the admin sees the real setting. */}
          {value && (!findModel(value.model) || !usable.includes(value.provider)) && <option value={encode(value)}>{`${providerLabel(value.provider)} · ${value.model}`}</option>}
          {AI_PROVIDERS.filter((p) => usable.includes(p)).map((p) => (
            <optgroup key={p} label={providerLabel(p)}>
              {modelsOf(p)
                .filter((m) => models.includes(m.id) || m.id === value?.model)
                .map((m) => (
                  <option key={m.id} value={encode({ provider: p, model: m.id })}>
                    {m.label}
                  </option>
                ))}
            </optgroup>
          ))}
        </Select>
      )}
    </Field>
  );
}

/** Which AI providers the school uses (within what the platform owner allows), the main and fallback AI, and the price of each model. */
export function AiModelsCard({ ai, providers, models, onChange }: { ai: AiConfig; providers: AdminSettings['providers']; models: string[]; onChange: (ai: AiConfig) => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [health, setHealth] = useState<Partial<Record<AiProviderId, AiHealth>>>({});
  const test = useMutation({
    mutationFn: ({ provider, model }: AiChoice) => api.post<AiHealth>('/api/admin/health/ai', { provider, model }),
    onSuccess: (r, v) => setHealth((h) => ({ ...h, [v.provider]: r })),
    onError: (e) => toast.error(errorMessage(t, e)),
  });

  const usable = providers.filter((p) => p.configured && ai.enabledProviders.includes(p.id)).map((p) => p.id);
  const inUse = new Set([ai.provider, ai.assessmentProvider, ai.fallback?.provider, ai.assessmentFallback?.provider]);
  const testModel = (p: AiProviderId) => (ai.provider === p ? ai.model : ai.fallback?.provider === p ? ai.fallback.model : modelsOf(p).find((m) => models.includes(m.id))?.id);
  const toggle = (id: AiProviderId, on: boolean) => onChange({ ...ai, enabledProviders: AI_PROVIDERS.filter((p) => (p === id ? on : ai.enabledProviders.includes(p))) });
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');

  return (
    <div className="space-y-4 sm:col-span-2">
      <fieldset className="rounded-xl border border-line p-3">
        <legend className="px-1 text-sm font-semibold">{t('admin.ai.providers')}</legend>
        <ul className="space-y-2">
          {providers.map((p) => {
            const h = health[p.id];
            return (
              <li key={p.id}>
                <div className="flex flex-wrap items-center gap-3">
                  <Checkbox label={providerLabel(p.id)} checked={ai.enabledProviders.includes(p.id)} disabled={inUse.has(p.id) || ((!p.configured || !p.allowed) && !ai.enabledProviders.includes(p.id))} onChange={(e) => toggle(p.id, e.target.checked)} />
                  <Badge tone={p.configured ? 'success' : 'neutral'}>{p.configured ? t('admin.ai.configured') : t('admin.ai.notConfigured')}</Badge>
                  {!p.allowed && <Badge tone="warn">{t('admin.ai.notAllowed')}</Badge>}
                  {p.configured && p.allowed && testModel(p.id) && (
                    <Button variant="secondary" size="sm" loading={test.isPending && test.variables?.provider === p.id} onClick={() => test.mutate({ provider: p.id, model: testModel(p.id)! })}>
                      🔌 {t('admin.ai.test')}
                    </Button>
                  )}
                </div>
                {h && (
                  <Alert tone={h.ok ? 'success' : 'danger'} className="mt-1">
                    {h.ok ? '✓' : '✗'} {h.model} · {h.latencyMs} ms {h.error && <ErrorCodeText code={h.error} />}
                  </Alert>
                )}
              </li>
            );
          })}
        </ul>
        {ai.enabledProviders.some((p) => p !== 'vertex') && <Alert className="mt-2">{t('admin.ai.privacy')}</Alert>}
      </fieldset>
      <div className="grid gap-3 sm:grid-cols-2">
        <ModelSelect label={t('admin.ai.model')} value={{ provider: ai.provider, model: ai.model }} usable={usable} models={models} onChange={(c) => c && onChange({ ...ai, provider: c.provider, model: c.model })} />
        <ModelSelect label={t('admin.ai.fallback')} hint={t('admin.ai.fallbackHint')} value={ai.fallback} usable={usable} models={models} optional={t('admin.ai.noFallback')} onChange={(c) => onChange({ ...ai, fallback: c })} />
        <ModelSelect label={t('admin.ai.assessmentModel')} value={{ provider: ai.assessmentProvider, model: ai.assessmentModel }} usable={usable} models={models} onChange={(c) => c && onChange({ ...ai, assessmentProvider: c.provider, assessmentModel: c.model })} />
        <ModelSelect label={t('admin.ai.assessmentFallback')} hint={t('admin.ai.assessmentFallbackHint')} value={ai.assessmentFallback} usable={usable} models={models} optional={t('admin.ai.noFallback')} onChange={(c) => onChange({ ...ai, assessmentFallback: c })} />
        <Field label={t('admin.ai.usdToVnd')} hint={t('admin.ai.usdToVndHint')}>
          {(id) => <Input id={id} type="number" min={0} max={1000000} value={ai.usdToVnd} onChange={(e) => onChange({ ...ai, usdToVnd: Number(e.target.value) })} />}
        </Field>
      </div>
      <details className="rounded-xl border border-line p-3">
        <summary className="cursor-pointer text-sm font-semibold">{t('admin.ai.modelPrices')}</summary>
        <p className="my-2 text-xs text-muted">{t('admin.ai.modelPricesHint')}</p>
        {AI_PROVIDERS.flatMap((p) => modelsOf(p)).filter((m) => models.includes(m.id)).map((m) => {
          const list = listPrice(m.id, day)!;
          const price = ai.modelPrices[m.id] ?? list;
          return (
            <div key={m.id} className="grid grid-cols-[1fr_6rem_6rem] items-center gap-2 border-t border-line py-1 text-sm">
              <span>{m.label}</span>
              <span className="text-right tabular-nums">{price.input}</span>
              <span className="text-right tabular-nums">{price.output}</span>
            </div>
          );
        })}
      </details>
    </div>
  );
}
