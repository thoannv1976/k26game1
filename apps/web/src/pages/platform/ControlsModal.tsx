import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { AI_PROVIDERS, listPrice, modelsOf, type AiProviderId, type PlatformControls } from '@ecs/shared';
import { api } from '../../api/client';
import type { PlatformControlsView } from '../../api/types';
import { errorMessage, validationIssues } from '../../i18n/errors';
import { Alert, Badge, Button, Checkbox, ErrorBox, Field, Input, Modal, PageSkeleton, Table } from '../../components/ui';
import { useToast } from '../../components/Toast';
import { providerLabel } from '../admin/aiShared';

const live = (p: AiProviderId) => modelsOf(p).filter((m) => m.status !== 'retired');

/** Limits of one school (cost, AIs, prices) and who administers it. */
export function ControlsModal({ id, onClose }: { id: string; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const toast = useToast();
  const key = ['platform-controls', id];
  const url = `/api/platform/tenants/${id}`;
  const q = useQuery({ queryKey: key, queryFn: () => api.get<PlatformControlsView>(`${url}/controls`), refetchOnWindowFocus: false });
  const [c, setC] = useState<PlatformControls | null>(null);
  useEffect(() => {
    if (q.data) setC((old) => old ?? q.data.controls);
  }, [q.data]);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['platform-costs'] });
    void qc.invalidateQueries({ queryKey: ['platform-tenants'] });
  };
  const save = useMutation({
    mutationFn: (body: PlatformControls) => api.put(`${url}/controls`, body),
    onSuccess: () => {
      toast.success(t('common.saved'));
      refresh();
      void qc.invalidateQueries({ queryKey: key });
    },
  });
  const admin = useMutation({
    mutationFn: (body: { uid: string; admin: boolean }) => api.put<Pick<PlatformControlsView, 'staff'>>(`${url}/admins`, body),
    onSuccess: (r) => {
      qc.setQueryData<PlatformControlsView>(key, (old) => (old ? { ...old, ...r } : old));
      toast.success(t('common.saved'));
      refresh();
    },
    onError: (e) => toast.error(errorMessage(t, e)),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (c) save.mutate(c);
  };
  const issues = validationIssues(save.error);
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');

  const number = (label: string, value: number, onChange: (n: number) => void, step: number | 'any' = 'any', hint?: string) => (
    <Field label={label} hint={hint}>
      {(fid) => <Input id={fid} type="number" inputMode="decimal" required min={0} max={100000} step={step} value={Number.isFinite(value) ? value : ''} onChange={(e) => onChange(e.target.value === '' ? NaN : Number(e.target.value))} />}
    </Field>
  );
  const toggleProvider = (p: AiProviderId, on: boolean) => c && setC({ ...c, allowedProviders: AI_PROVIDERS.filter((x) => (x === p ? on : c.allowedProviders.includes(x))) });
  const isOn = (model: string) => !c?.allowedModels || c.allowedModels.includes(model);
  const toggleModel = (model: string, on: boolean) => {
    if (!c) return;
    const all = AI_PROVIDERS.flatMap(live).map((m) => m.id);
    const next = all.filter((m) => (m === model ? on : isOn(m)));
    setC({ ...c, allowedModels: next.length === all.length ? null : next });
  };
  const setPrice = (model: string, field: 'input' | 'output', v: string) => {
    if (!c) return;
    const { [model]: old, ...rest } = c.modelPrices;
    setC({ ...c, modelPrices: v === '' ? rest : { ...rest, [model]: { ...(old ?? listPrice(model, day)!), [field]: Number(v) } } });
  };

  return (
    <Modal open onClose={onClose} size="xl" title={t('platform.limitsOf', { name: q.data?.name ?? id })} footer={<Button onClick={onClose}>{t('common.done')}</Button>}>
      {q.isError ? (
        <ErrorBox error={q.error} onRetry={() => void q.refetch()} />
      ) : !c || !q.data ? (
        <PageSkeleton />
      ) : (
        <div className="space-y-6">
          <form onSubmit={submit} className="space-y-4">
            {q.data.blocked.length > 0 && <Alert>{t('platform.blocked', { models: q.data.blocked.map((b) => b.model).join(', ') })}</Alert>}
            {number(t('platform.cap'), c.monthlyCapUsd, (v) => setC({ ...c, monthlyCapUsd: v }), 0.01, t('platform.capHint'))}
            <fieldset className="rounded-xl border border-line p-3">
              <legend className="px-1 text-sm font-semibold">{t('platform.allowedAis')}</legend>
              <p className="text-xs text-muted">{t('platform.allowedAisHint')}</p>
              {AI_PROVIDERS.map((p) => {
                const on = c.allowedProviders.includes(p);
                const configured = q.data.providers.find((x) => x.id === p)?.configured;
                return (
                  <div key={p} className="mt-2 border-t border-line pt-2">
                    <div className="flex flex-wrap items-center gap-3">
                      <Checkbox label={<span className="font-semibold">{providerLabel(p)}</span>} checked={on} disabled={p === 'vertex'} onChange={(e) => toggleProvider(p, e.target.checked)} />
                      <Badge tone={configured ? 'success' : 'neutral'}>{configured ? t('admin.ai.configured') : t('admin.ai.notConfigured')}</Badge>
                    </div>
                    {on && (
                      <div className="grid gap-x-4 pl-6 sm:grid-cols-2">
                        {live(p).map((m) => {
                          const price = c.modelPrices[m.id] ?? listPrice(m.id, day)!;
                          return <Checkbox key={m.id} checked={isOn(m.id)} onChange={(e) => toggleModel(m.id, e.target.checked)} label={<>{m.label} <span className="text-xs text-muted tabular-nums">{price.input} / {price.output}</span></>} />;
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </fieldset>
            <details className="rounded-xl border border-line p-3">
              <summary className="cursor-pointer text-sm font-semibold">{t('platform.prices')}</summary>
              <p className="my-2 text-xs text-muted">{t('platform.pricesHint')}</p>
              <div className="grid gap-3 sm:grid-cols-2">
                {number(t('admin.ai.sttMinute'), c.pricing.sttPerMinute, (v) => setC({ ...c, pricing: { ...c.pricing, sttPerMinute: v } }))}
                {number(t('admin.ai.ttsChars'), c.pricing.ttsPer1MChars, (v) => setC({ ...c, pricing: { ...c.pricing, ttsPer1MChars: v } }))}
              </div>
              <div className="mt-3">
                {AI_PROVIDERS.flatMap(live).map((m) => {
                  const list = listPrice(m.id, day)!;
                  const own = c.modelPrices[m.id];
                  return (
                    <div key={m.id} className="grid grid-cols-[1fr_6rem_6rem] items-center gap-2 border-t border-line py-1 text-sm">
                      <span>{m.label}</span>
                      <Input aria-label={`${m.label} – ${t('admin.ai.inputTokens')}`} type="number" min={0} step="any" placeholder={String(list.input)} value={own?.input ?? ''} onChange={(e) => setPrice(m.id, 'input', e.target.value)} />
                      <Input aria-label={`${m.label} – ${t('admin.ai.outputTokens')}`} type="number" min={0} step="any" placeholder={String(list.output)} value={own?.output ?? ''} onChange={(e) => setPrice(m.id, 'output', e.target.value)} />
                    </div>
                  );
                })}
              </div>
            </details>
            {save.isError && (
              <Alert tone="danger">
                {errorMessage(t, save.error)}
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
            )}
            <Button type="submit" loading={save.isPending}>
              {t('platform.saveLimits')}
            </Button>
          </form>

          <section>
            <h3 className="font-semibold">{t('platform.adminsTitle')}</h3>
            <p className="mb-2 text-xs text-muted">{t('platform.adminsHint')}</p>
            {q.data.staff.length === 0 ? (
              <Alert>{t('platform.noStaff')}</Alert>
            ) : (
              <Table>
                <thead>
                  <tr>
                    <th>{t('common.name')}</th>
                    <th>{t('platform.account')}</th>
                    <th>{t('admin.users.role')}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {q.data.staff.map((s) => (
                    <tr key={s.uid}>
                      <td>
                        {s.displayName}
                        <div className="text-xs text-muted">{s.email}</div>
                      </td>
                      <td className="text-xs">
                        {s.lms ? 'LMS' : t('platform.direct')}
                        <div className="font-mono text-muted">{s.uid.slice(0, 14)}…</div>
                      </td>
                      <td>
                        <Badge tone={s.admin ? 'danger' : 'primary'}>{t(s.admin ? 'roles.school_admin' : 'roles.teacher')}</Badge>
                      </td>
                      <td className="text-right">
                        <Button size="sm" variant={s.admin ? 'ghost' : 'secondary'} className={s.admin ? 'text-danger' : ''} disabled={s.disabled} loading={admin.isPending && admin.variables?.uid === s.uid} onClick={() => admin.mutate({ uid: s.uid, admin: !s.admin })}>
                          {s.admin ? t('platform.removeAdmin') : t('platform.makeAdmin')}
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </section>
        </div>
      )}
    </Modal>
  );
}
