import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api, qs } from '../../api/client';
import type { PlatformCosts } from '../../api/types';
import { errorMessage } from '../../i18n/errors';
import { downloadBlob, formatUsd, monthKeyNow } from '../../lib/format';
import { Alert, Button, Card, EmptyState, ErrorBox, Field, Input, PageSkeleton, ProgressBar, SectionTitle, StatCard, Table } from '../../components/ui';
import { useToast } from '../../components/Toast';
import { ErrorCodeText, money, num, providerLabel } from '../admin/aiShared';

/** Cost of every school in one month, against the limit set for it. Totals only: no student data. */
export function CostsCard({ onManage }: { onManage: (id: string) => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [month, setMonth] = useState(monthKeyNow());
  const [exporting, setExporting] = useState(false);
  const q = useQuery({ queryKey: ['platform-costs', month], queryFn: () => api.get<PlatformCosts>(`/api/platform/costs${qs({ month })}`), placeholderData: (prev) => prev });

  const exportCsv = async () => {
    setExporting(true);
    try {
      downloadBlob(await api.blob(`/api/platform/costs.csv${qs({ month })}`), `costs-${month}.csv`);
    } catch (e) {
      toast.error(errorMessage(t, e));
    } finally {
      setExporting(false);
    }
  };

  const d = q.data;
  const sum = (f: (s: PlatformCosts['schools'][number]) => number) => (d ? d.schools.reduce((n, s) => n + f(s), 0) : 0);
  const games = sum((s) => s.sessions);

  return (
    <Card>
      <SectionTitle
        actions={
          <div className="flex flex-wrap items-end gap-2">
            <Field label={t('platform.month')} className="w-44">
              {(id) => <Input id={id} type="month" value={`${month.slice(0, 4)}-${month.slice(4, 6)}`} onChange={(e) => e.target.value && setMonth(e.target.value.replace('-', ''))} />}
            </Field>
            <Button variant="secondary" onClick={() => void exportCsv()} loading={exporting}>
              ⬇ CSV
            </Button>
          </div>
        }
      >
        {t('platform.costs')}
      </SectionTitle>
      {q.isPending ? (
        <PageSkeleton />
      ) : q.isError ? (
        <ErrorBox error={q.error} onRetry={() => void q.refetch()} />
      ) : d!.schools.length === 0 ? (
        <EmptyState icon="🏫" title={t('platform.empty')} />
      ) : (
        <div className="grid grid-cols-1 gap-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatCard label={t('platform.totalCost')} value={money(d!.totalUsd)} hint={t('platform.ofCaps', { cap: formatUsd(d!.capUsd) })} />
            <StatCard label={t('platform.llm')} value={money(sum((s) => s.llmUsd))} />
            <StatCard label={t('platform.speech')} value={money(sum((s) => s.sttUsd + s.ttsUsd))} />
            <StatCard label={t('platform.games')} value={num(games)} hint={games > 0 ? t('platform.perGame', { cost: money(d!.totalUsd / games) }) : undefined} />
          </div>
          {d!.schools
            .flatMap((s) => s.alerts.map((a) => ({ ...a, school: s.name })))
            .map((a) => (
              <Alert key={`${a.school}~${a.provider}`} tone="danger">
                ⛔ {a.school} · {providerLabel(a.provider)}: <ErrorCodeText code={a.code} />
              </Alert>
            ))}
          <Table>
            <thead>
              <tr>
                <th>{t('platform.school')}</th>
                <th>{t('platform.costOfLimit')}</th>
                <th>{t('platform.llm')}</th>
                <th>{t('platform.speech')}</th>
                <th>{t('platform.games')}</th>
                <th>{t('platform.failures')}</th>
                <th>{t('platform.admins')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {d!.schools.map((s) => {
                const ratio = s.limitUsd > 0 ? s.countedUsd / s.limitUsd : 1;
                const peak = Math.max(...s.history.map((h) => h.costUsd));
                return (
                  <tr key={s.id}>
                    <td>
                      <div className="font-medium">{s.name}</div>
                      <div className="font-mono text-xs text-muted">{s.id}</div>
                    </td>
                    <td className="min-w-44">
                      <div className="mb-1 flex justify-between gap-2 tabular-nums">
                        <span className="font-semibold">{money(s.countedUsd)}</span>
                        <span className="text-muted">/ {formatUsd(s.limitUsd)}</span>
                      </div>
                      <ProgressBar value={Math.min(ratio, 1)} max={1} tone={ratio >= 1 ? 'danger' : ratio >= s.warnRatio ? 'warn' : 'primary'} marker={s.warnRatio} label={`${s.name}: ${Math.round(ratio * 100)}%`} />
                      {ratio >= 1 ? <div className="mt-1 text-xs font-semibold text-danger">⛔ {t('platform.stopped')}</div> : ratio >= s.warnRatio ? <div className="mt-1 text-xs font-semibold text-warn">⚠️ {Math.round(ratio * 100)}%</div> : null}
                      {Math.abs(s.totalUsd - s.countedUsd) > 0.005 && <div className="mt-1 text-xs text-muted">{t('platform.recalculated', { cost: money(s.totalUsd) })}</div>}
                      {peak > 0 && (
                        <details className="mt-1 text-xs text-muted">
                          <summary className="cursor-pointer">{t('platform.history')}</summary>
                          <ul className="tabular-nums">
                            {s.history.map((h) => (
                              <li key={h.month} className="flex justify-between gap-2">
                                <span>{`${h.month.slice(4)}/${h.month.slice(0, 4)}`}</span>
                                <span>{money(h.costUsd)}</span>
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </td>
                    <td className="tabular-nums">{money(s.llmUsd)}</td>
                    <td className="tabular-nums">{money(s.sttUsd + s.ttsUsd)}</td>
                    <td className="tabular-nums">
                      {num(s.sessions)}
                      {s.costPerSession !== null && <div className="text-xs text-muted">{t('platform.perGame', { cost: money(s.costPerSession) })}</div>}
                    </td>
                    <td className="tabular-nums">{s.calls > 0 ? `${num(s.failures)} / ${num(s.calls)}` : '—'}</td>
                    <td className="tabular-nums">{s.admins === 0 ? <span className="font-semibold text-warn">⚠️ 0</span> : s.admins}</td>
                    <td className="text-right">
                      <Button size="sm" variant="secondary" onClick={() => onManage(s.id)}>
                        {t('platform.manage')}
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
          <p className="text-xs text-muted">{t('platform.costNote')}</p>
        </div>
      )}
    </Card>
  );
}
