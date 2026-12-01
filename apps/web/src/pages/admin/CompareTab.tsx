import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { PRICES_CHECKED_ON } from '@ecs/shared';
import { api, qs } from '../../api/client';
import type { AiCompare } from '../../api/types';
import { Alert, Badge, Card, EmptyState, ErrorBox, PageSkeleton, SectionTitle, StatCard, Table } from '../../components/ui';
import { BenchmarkCard } from './BenchmarkCard';
import { PeriodFields, money, monthPeriod, num, providerLabel, vnd, type Period } from './aiShared';

/** What the same tokens would cost on every model (free), and what each AI really cost. */
export function CompareTab() {
  const { t } = useTranslation();
  const [period, setPeriod] = useState<Period>(monthPeriod());
  const q = useQuery({ queryKey: ['admin-ai-compare', period], queryFn: () => api.get<AiCompare>(`/api/admin/ai-compare${qs({ from: period.from, to: period.to })}`) });

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end gap-3">
        <PeriodFields value={period} onChange={setPeriod} />
      </div>
      {q.isPending ? (
        <PageSkeleton />
      ) : q.isError ? (
        <ErrorBox error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        (() => {
          const d = q.data;
          const max = Math.max(...d.estimates.map((e) => e.costUsd), 1e-12);
          const current = d.estimates.find((e) => e.current);
          return (
            <>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <StatCard label={t('admin.compare.sampleCalls')} value={num(d.sample.calls)} />
                <StatCard label={t('admin.usage.inputTokens')} value={num(d.sample.inputTokens)} />
                <StatCard label={t('admin.usage.outputTokens')} value={num(d.sample.outputTokens)} />
                <StatCard label={t('admin.usage.sessions')} value={num(d.sessions)} />
              </div>
              <Card>
                <SectionTitle>{t('admin.compare.estimate')}</SectionTitle>
                <Alert className="mb-3">{t('admin.compare.assumption', { date: PRICES_CHECKED_ON })}</Alert>
                {d.truncated && <Alert className="mb-3">{t('admin.usage.truncated')}</Alert>}
                {d.sample.calls === 0 ? (
                  <EmptyState icon="📊" title={t('admin.usage.emptyPeriod')} />
                ) : (
                  <Table>
                    <thead>
                      <tr>
                        <th>{t('admin.compare.model')}</th>
                        <th>{t('admin.compare.price')}</th>
                        <th>{t('admin.compare.total')}</th>
                        <th>{t('admin.compare.perGame')}</th>
                        <th>{t('admin.compare.versus')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.estimates.map((e) => (
                        <tr key={e.model}>
                          <td>
                            <a className="font-semibold underline-offset-2 hover:underline" href={e.sourceUrl} target="_blank" rel="noreferrer">
                              {e.label}
                            </a>{' '}
                            {e.current && <Badge tone="primary">{t('admin.compare.current')}</Badge>} {e.status === 'preview' && <Badge>{t('admin.compare.preview')}</Badge>} {!e.allowed && <Badge tone="warn">{t('admin.ai.notAllowed')}</Badge>}
                            <div className="text-xs text-muted">
                              {providerLabel(e.provider)} · <span className="font-mono">{e.model}</span>
                            </div>
                          </td>
                          <td className="tabular-nums">
                            {e.price.input} / {e.price.output}
                            {e.custom && <div className="text-xs text-muted">{t('admin.compare.customPrice')}</div>}
                            {e.nextPrice && <div className="text-xs text-muted">{t('admin.compare.nextPrice', { date: `${e.nextPrice.from.slice(6, 8)}/${e.nextPrice.from.slice(4, 6)}/${e.nextPrice.from.slice(0, 4)}`, input: e.nextPrice.input, output: e.nextPrice.output })}</div>}
                          </td>
                          <td className="tabular-nums">
                            {money(e.costUsd)}
                            <div className="mt-1 h-1.5 w-32 rounded-full bg-surface-2" title={money(e.costUsd)} aria-hidden="true">
                              <div className="h-1.5 rounded-full bg-primary" style={{ width: `${Math.max(1, (e.costUsd / max) * 100)}%` }} />
                            </div>
                            {d.usdToVnd > 0 && <div className="text-xs text-muted">{vnd(e.costUsd, d.usdToVnd)}</div>}
                          </td>
                          <td className="tabular-nums">{e.costPerSession === null ? '—' : money(e.costPerSession)}</td>
                          <td className="tabular-nums">{!current || e.current || current.costUsd === 0 ? '—' : `×${(e.costUsd / current.costUsd).toFixed(2)}`}</td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                )}
              </Card>
              <Card>
                <SectionTitle>{t('admin.compare.actual')}</SectionTitle>
                {d.actual.length === 0 ? (
                  <EmptyState icon="📊" title={t('admin.usage.emptyPeriod')} />
                ) : (
                  <Table>
                    <thead>
                      <tr>
                        <th>{t('admin.compare.model')}</th>
                        <th>{t('admin.usage.callsCol')}</th>
                        <th>{t('admin.usage.failures')}</th>
                        <th>{t('admin.compare.tokensPerCall')}</th>
                        <th>{t('admin.usage.cost')}</th>
                        <th>{t('admin.compare.perCall')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.actual.map((a) => {
                        const ok = a.calls - a.failures;
                        return (
                          <tr key={`${a.provider}~${a.model}`}>
                            <td>
                              {providerLabel(a.provider)}
                              <div className="font-mono text-xs text-muted">{a.model || '—'}</div>
                            </td>
                            <td className="tabular-nums">{num(a.calls)}</td>
                            <td className="tabular-nums">{num(a.failures)}</td>
                            <td className="tabular-nums">{ok > 0 ? `${num(a.inputTokens / ok)} / ${num(a.outputTokens / ok)}` : '—'}</td>
                            <td className="tabular-nums">{money(a.costUsd)}</td>
                            <td className="tabular-nums">{ok > 0 ? money(a.costUsd / ok) : '—'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </Table>
                )}
              </Card>
            </>
          );
        })()
      )}
      <BenchmarkCard />
    </div>
  );
}
