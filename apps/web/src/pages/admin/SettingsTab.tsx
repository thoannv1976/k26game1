import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { AiConfig, QuotaConfig } from '@ecs/shared';
import { api } from '../../api/client';
import type { AdminSettings } from '../../api/types';
import { errorMessage, validationIssues } from '../../i18n/errors';
import { Alert, Button, Card, ErrorBox, Field, Input, PageSkeleton, SectionTitle, Select } from '../../components/ui';
import { useToast } from '../../components/Toast';
import { AiModelsCard } from './AiModelsCard';

function Issues({ error }: { error: unknown }) {
  const { t } = useTranslation();
  if (!error) return null;
  const issues = validationIssues(error);
  return (
    <Alert tone="danger">
      {errorMessage(t, error)}
      {issues.length > 0 && (
        <ul className="mt-1 list-disc pl-5 text-xs">
          {issues.map((i, n) => (
            <li key={n}>
              {i.path}: {i.message}
            </li>
          ))}
        </ul>
      )}
    </Alert>
  );
}

function NumberField({ label, value, onChange, min, max, step = 1, hint }: { label: string; value: number; onChange: (n: number) => void; min?: number; max?: number; step?: number; hint?: string }) {
  return (
    <Field label={label} hint={hint}>
      {(id) => <Input id={id} type="number" inputMode="decimal" min={min} max={max} step={step} value={Number.isFinite(value) ? value : ''} onChange={(e) => onChange(e.target.value === '' ? NaN : Number(e.target.value))} required />}
    </Field>
  );
}

export function SettingsTab() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['admin-settings'], queryFn: () => api.get<AdminSettings>('/api/admin/settings') });
  const [ai, setAi] = useState<AiConfig | null>(null);
  const [quotas, setQuotas] = useState<QuotaConfig | null>(null);

  useEffect(() => {
    if (q.data) {
      setAi(q.data.aiConfig);
      setQuotas(q.data.quotas);
    }
  }, [q.data]);

  const saveAi = useMutation({
    mutationFn: (body: AiConfig) => api.put('/api/admin/ai-config', body),
    onSuccess: () => {
      toast.success(t('common.saved'));
      void qc.invalidateQueries({ queryKey: ['admin-settings'] });
    },
  });
  const saveQuotas = useMutation({
    mutationFn: (body: QuotaConfig) => api.put('/api/admin/quotas', body),
    onSuccess: () => {
      toast.success(t('common.saved'));
      void qc.invalidateQueries({ queryKey: ['admin-settings'] });
    },
  });
  if (q.isPending || !ai || !quotas) return q.isError ? <ErrorBox error={q.error} onRetry={() => void q.refetch()} /> : <PageSkeleton />;

  const cap = q.data!.limits.monthlyCapUsd;
  const onAi = (e: FormEvent) => {
    e.preventDefault();
    saveAi.mutate(ai);
  };
  const onQuotas = (e: FormEvent) => {
    e.preventDefault();
    saveQuotas.mutate(quotas);
  };

  return (
    <div className="grid gap-6 xl:grid-cols-2">
      <Card>
        <SectionTitle>{t('admin.ai.title')}</SectionTitle>
        <form onSubmit={onAi} className="grid gap-3 sm:grid-cols-2">
          <AiModelsCard ai={ai} providers={q.data!.providers} models={q.data!.limits.models} onChange={setAi} />
          <NumberField label={t('admin.ai.temperature')} value={ai.temperature} min={0} max={1.5} step={0.05} onChange={(v) => setAi({ ...ai, temperature: v })} />
          <NumberField label={t('admin.ai.historyTurns')} value={ai.historyTurns} min={2} max={40} onChange={(v) => setAi({ ...ai, historyTurns: v })} />
          <Field label={t('admin.ai.accent')}>
            {(id) => (
              <Select id={id} value={ai.defaultAccent} onChange={(e) => setAi({ ...ai, defaultAccent: e.target.value as AiConfig['defaultAccent'] })}>
                <option value="mission">{t('admin.ai.accentMission')}</option>
                <option value="en-US">en-US</option>
                <option value="en-GB">en-GB</option>
              </Select>
            )}
          </Field>
          <NumberField label={t('admin.ai.retention')} hint={t('admin.ai.retentionHint')} value={ai.audioRetentionDays} min={0} max={365} onChange={(v) => setAi({ ...ai, audioRetentionDays: v })} />
          <div className="sm:col-span-2">
            <Issues error={saveAi.error} />
          </div>
          <div className="sm:col-span-2">
            <Button type="submit" loading={saveAi.isPending}>
              {t('common.save')}
            </Button>
          </div>
        </form>
      </Card>

      <Card>
        <SectionTitle>{t('admin.quotas.title')}</SectionTitle>
        <form onSubmit={onQuotas} className="grid gap-3 sm:grid-cols-2">
          <NumberField label={t('admin.quotas.aiCalls')} value={quotas.aiCallsPerStudentPerDay} min={0} max={5000} onChange={(v) => setQuotas({ ...quotas, aiCallsPerStudentPerDay: v })} />
          <NumberField label={t('admin.quotas.attempts')} value={quotas.attemptsPerMissionPerDay} min={1} max={100} onChange={(v) => setQuotas({ ...quotas, attemptsPerMissionPerDay: v })} />
          <NumberField label={t('admin.quotas.sessionMinutes')} value={quotas.maxSessionMinutes} min={3} max={60} onChange={(v) => setQuotas({ ...quotas, maxSessionMinutes: v })} />
          <NumberField label={t('admin.quotas.recordSeconds')} value={quotas.maxRecordSeconds} min={5} max={60} onChange={(v) => setQuotas({ ...quotas, maxRecordSeconds: v })} />
          <NumberField label={t('admin.quotas.outputTokens')} value={quotas.maxOutputTokens} min={128} max={8192} onChange={(v) => setQuotas({ ...quotas, maxOutputTokens: v })} />
          <NumberField label={t('admin.quotas.budget')} hint={t('admin.quotas.budgetHint', { cap: `$${cap}` })} value={quotas.monthlyBudgetUsd} min={0} max={cap} step={0.01} onChange={(v) => setQuotas({ ...quotas, monthlyBudgetUsd: v })} />
          <NumberField label={t('admin.quotas.warnRatio')} hint={t('admin.quotas.warnRatioHint')} value={quotas.warnRatio} min={0.1} max={1} step={0.05} onChange={(v) => setQuotas({ ...quotas, warnRatio: v })} />
          <Field label={t('admin.quotas.onExceeded')}>
            {(id) => (
              <Select id={id} value={quotas.onBudgetExceeded} onChange={(e) => setQuotas({ ...quotas, onBudgetExceeded: e.target.value as QuotaConfig['onBudgetExceeded'] })}>
                <option value="block">{t('admin.quotas.block')}</option>
                <option value="warn_only">{t('admin.quotas.warnOnly')}</option>
              </Select>
            )}
          </Field>
          <div className="sm:col-span-2">
            <Issues error={saveQuotas.error} />
          </div>
          <div className="sm:col-span-2">
            <Button type="submit" loading={saveQuotas.isPending}>
              {t('common.save')}
            </Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
