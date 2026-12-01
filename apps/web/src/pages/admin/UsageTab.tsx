import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api, qs } from '../../api/client';
import type { UsageReport } from '../../api/types';
import { errorMessage } from '../../i18n/errors';
import { downloadBlob, formatDate, formatUsd } from '../../lib/format';
import { Alert, Button, Card, EmptyState, ErrorBox, Field, PageSkeleton, ProgressBar, SectionTitle, Select, StatCard, Table } from '../../components/ui';
import { useToast } from '../../components/Toast';
import { ErrorCodeText, PeriodFields, daysOf, money, monthPeriod, num, providerLabel, vnd, type Period } from './aiShared';

interface DayPoint {
  day: string;
  label: string;
  calls: number;
  costUsd: number;
}

/** Single-series daily cost bar chart (one hue, rounded tops, hover tooltip, table fallback). */
function DailyBars({ points }: { points: DayPoint[] }) {
  const { t } = useTranslation();
  const [hover, setHover] = useState<number | null>(null);
  const W = 960;
  const H = 240;
  const pad = { l: 70, r: 8, t: 12, b: 28 };
  const max = Math.max(...points.map((p) => p.costUsd), 0.0001);
  const nice = (() => {
    const exp = Math.pow(10, Math.floor(Math.log10(max)));
    const f = max / exp;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * exp;
  })();
  const iw = W - pad.l - pad.r;
  const ih = H - pad.t - pad.b;
  const slot = iw / points.length;
  const bw = Math.max(2, slot - 2);
  const y = (v: number) => pad.t + ih - (v / nice) * ih;
  const step = Math.max(1, Math.ceil(points.length / 8)); // labels never overlap, whatever the period
  const hp = hover !== null ? points[hover] : null;
  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label={t('admin.usage.chartLabel')} onMouseLeave={() => setHover(null)}>
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line x1={pad.l} x2={W - pad.r} y1={y(nice * f)} y2={y(nice * f)} stroke="var(--ecs-line)" strokeWidth="1" />
            <text x={pad.l - 6} y={y(nice * f) + 4} textAnchor="end" fontSize="11" fill="var(--ecs-muted)">
              {formatUsd(nice * f)}
            </text>
          </g>
        ))}
        {points.map((p, i) => {
          const x = pad.l + i * slot + 1;
          const h = Math.max(0, pad.t + ih - y(p.costUsd));
          const r = Math.min(4, bw / 2, h);
          const top = pad.t + ih - h;
          return (
            <g key={p.day} onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} tabIndex={0} aria-label={`${p.label}: ${formatUsd(p.costUsd)}, ${p.calls}`}>
              <rect x={pad.l + i * slot} y={pad.t} width={slot} height={ih} fill="transparent" />
              {h > 0 && (
                <path
                  d={`M${x},${pad.t + ih} V${top + r} Q${x},${top} ${x + r},${top} H${x + bw - r} Q${x + bw},${top} ${x + bw},${top + r} V${pad.t + ih} Z`}
                  fill="var(--ecs-primary)"
                  opacity={hover === null || hover === i ? 1 : 0.45}
                />
              )}
              {(i % step === 0) && (
                <text x={x + bw / 2} y={H - 8} textAnchor="middle" fontSize="11" fill="var(--ecs-muted)">
                  {p.label}
                </text>
              )}
            </g>
          );
        })}
        <line x1={pad.l} x2={W - pad.r} y1={pad.t + ih} y2={pad.t + ih} stroke="var(--ecs-muted)" strokeWidth="1" />
      </svg>
      {hp && (
        <div className="pointer-events-none absolute top-0 right-0 rounded-lg border border-line bg-surface px-3 py-2 text-xs shadow-md" role="status">
          <div className="font-semibold">{t('admin.usage.day', { day: hp.label })}</div>
          <div>{formatUsd(hp.costUsd)}</div>
          <div className="text-muted">{t('admin.usage.calls', { count: hp.calls })}</div>
        </div>
      )}
      <details className="mt-2 text-sm">
        <summary className="cursor-pointer text-muted">{t('admin.usage.showTable')}</summary>
        <Table className="mt-2">
          <thead>
            <tr>
              <th>{t('teacher.date')}</th>
              <th>{t('admin.usage.callsCol')}</th>
              <th>{t('admin.usage.cost')}</th>
            </tr>
          </thead>
          <tbody>
            {points
              .filter((p) => p.calls > 0)
              .map((p) => (
                <tr key={p.day}>
                  <td>{`${p.day.slice(6, 8)}/${p.day.slice(4, 6)}`}</td>
                  <td className="tabular-nums">{p.calls}</td>
                  <td className="tabular-nums">{formatUsd(p.costUsd)}</td>
                </tr>
              ))}
          </tbody>
        </Table>
      </details>
    </div>
  );
}

const isLlmKind = (k: string) => k !== 'stt' && k !== 'tts';

export function UsageTab() {
  const { t } = useTranslation();
  const toast = useToast();
  const [period, setPeriod] = useState<Period>(monthPeriod());
  const [provider, setProvider] = useState('');
  const [model, setModel] = useState('');
  const [courseId, setCourseId] = useState('');
  const [exporting, setExporting] = useState(false);
  const params = { from: period.from, to: period.to, provider: provider || undefined, model: model || undefined, courseId: courseId || undefined };
  const q = useQuery({ queryKey: ['admin-usage', params], queryFn: () => api.get<UsageReport>(`/api/admin/usage${qs(params)}`), placeholderData: (prev) => prev });

  const exportCsv = async () => {
    setExporting(true);
    try {
      downloadBlob(await api.blob(`/api/admin/usage.csv${qs(params)}`), `usage-${period.from}-${period.to}.csv`);
    } catch (e) {
      toast.error(errorMessage(t, e));
    } finally {
      setExporting(false);
    }
  };

  const filter = (label: string, value: string, set: (v: string) => void, options: { id: string; label: string }[]) => (
    <Field label={label} className="w-44">
      {(id) => (
        <Select id={id} value={value} onChange={(e) => set(e.target.value)}>
          <option value="">{t('admin.usage.all')}</option>
          {value && !options.some((o) => o.id === value) && <option value={value}>{value}</option>}
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </Select>
      )}
    </Field>
  );
  const opt = q.data?.options;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end gap-3">
        <PeriodFields value={period} onChange={setPeriod} />
        {filter(t('admin.usage.provider'), provider, setProvider, (opt?.providers ?? []).map((p) => ({ id: p, label: providerLabel(p) })))}
        {filter(t('admin.usage.model'), model, setModel, (opt?.models ?? []).map((m) => ({ id: m, label: m })))}
        {filter(t('admin.usage.course'), courseId, setCourseId, (opt?.courses ?? []).map((c) => ({ id: c.id, label: c.code })))}
        <Button variant="secondary" onClick={() => void exportCsv()} loading={exporting}>
          ⬇ {t('admin.usage.export')}
        </Button>
      </div>
      {q.isPending ? (
        <PageSkeleton />
      ) : q.isError ? (
        <ErrorBox error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        (() => {
          const d = q.data;
          const rate = d.usdToVnd;
          const ratio = d.budget.usedRatio;
          const tone = ratio >= 1 ? 'danger' : ratio >= d.budget.warnRatio ? 'warn' : 'primary';
          const points: DayPoint[] = daysOf(period).map((day) => {
            const v = d.byDay[day];
            return { day, label: `${day.slice(6, 8)}/${day.slice(4, 6)}`, calls: v?.calls ?? 0, costUsd: v?.costUsd ?? 0 };
          });
          const recorded = Math.abs(d.totals.recalcUsd - d.totals.costUsd) > 0.000001 ? t('admin.usage.recorded', { cost: money(d.totals.costUsd) }) : null;
          const pct = (part: number, whole: number) => (whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : '—');
          const share = (v: number) => pct(v, d.totals.recalcUsd);
          return (
            <>
              {d.alerts.map((a) => (
                <Alert key={a.provider} tone="danger">
                  ⛔ <strong>{providerLabel(a.provider)}</strong>: <ErrorCodeText code={a.code} /> ({formatDate(a.at, 'vi', true)})
                </Alert>
              ))}
              {d.truncated && <Alert>{t('admin.usage.truncated')}</Alert>}
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <StatCard label={t('admin.usage.cost')} value={money(d.totals.recalcUsd)} hint={[vnd(d.totals.recalcUsd, rate), recorded, t('admin.usage.entries', { count: d.entries })].filter(Boolean).join(' · ')} />
                <StatCard label={t('admin.usage.perGame')} value={d.costPerSession === null ? '—' : money(d.costPerSession)} hint={[d.costPerSession === null ? null : vnd(d.costPerSession, rate), t('admin.usage.sessionsCount', { count: d.sessions })].filter(Boolean).join(' · ')} />
                <StatCard label={t('admin.usage.inputTokens')} value={num(d.totals.inputTokens)} hint={t('admin.usage.cached', { count: d.totals.cachedInputTokens })} />
                <StatCard label={t('admin.usage.outputTokens')} value={num(d.totals.outputTokens)} />
                <StatCard label={t('admin.usage.llmCost')} value={money(d.totals.llmUsd)} hint={share(d.totals.llmUsd)} />
                <StatCard label={t('admin.usage.sttCost')} value={money(d.totals.sttUsd)} hint={`${share(d.totals.sttUsd)} · ${(d.totals.sttSeconds / 60).toFixed(1)} ${t('admin.usage.sttMinutes')}`} />
                <StatCard label={t('admin.usage.ttsCost')} value={money(d.totals.ttsUsd)} hint={`${share(d.totals.ttsUsd)} · ${num(d.totals.ttsChars)} ${t('admin.usage.ttsChars')}`} />
                <StatCard label={t('admin.usage.errorRate')} value={pct(d.totals.llmFailures, d.totals.llmCalls)} hint={t('admin.usage.reliability', { gaveUp: d.totals.gaveUp, fallbacks: d.totals.fallbacks })} />
              </div>
              <Card>
                <SectionTitle>
                  {t('admin.usage.budget')} ({d.budget.month.slice(4)}/{d.budget.month.slice(0, 4)})
                </SectionTitle>
                <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2 text-sm">
                  <span>
                    <span className="text-lg font-bold">{money(d.budget.usedUsd)}</span> / {formatUsd(d.budget.monthlyBudgetUsd)}
                  </span>
                  <span className="font-semibold">
                    {Math.round(ratio * 100)}% · {t('admin.usage.warnAt', { percent: Math.round(d.budget.warnRatio * 100) })} · {d.budget.policy === 'block' ? t('admin.quotas.block') : t('admin.quotas.warnOnly')}
                  </span>
                </div>
                <ProgressBar value={Math.min(ratio, 1)} max={1} tone={tone} marker={d.budget.warnRatio} label={t('admin.usage.budget')} />
                {ratio >= d.budget.warnRatio && (
                  <Alert tone={ratio >= 1 ? 'danger' : 'warn'} className="mt-3">
                    {ratio >= 1 ? '⛔' : '⚠️'} {ratio >= 1 ? t('admin.usage.overBudget') : t('admin.usage.nearBudget')}
                  </Alert>
                )}
                <p className="mt-3 text-xs text-muted">{t('admin.usage.capNote', { cap: formatUsd(d.budget.capUsd) })}</p>
                <p className="mt-1 text-xs text-muted">{t('admin.usage.note')}</p>
              </Card>
              <Card>
                <SectionTitle>{t('admin.usage.byDay')}</SectionTitle>
                {d.entries === 0 ? <EmptyState icon="📉" title={t('admin.usage.emptyPeriod')} /> : <DailyBars points={points} />}
              </Card>
              <Card>
                <SectionTitle>{t('admin.usage.byModel')}</SectionTitle>
                <Table>
                  <thead>
                    <tr>
                      <th>{t('admin.usage.model')}</th>
                      <th>{t('admin.usage.callsCol')}</th>
                      <th>{t('admin.usage.failures')}</th>
                      <th>{t('admin.usage.fallbacks')}</th>
                      <th>{t('admin.usage.inputTokens')}</th>
                      <th>{t('admin.usage.outputTokens')}</th>
                      <th>{t('admin.usage.cost')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.byModel.map((m) => (
                      <tr key={`${m.provider}~${m.model}`}>
                        <td>
                          {providerLabel(m.provider)}
                          <div className="font-mono text-xs text-muted">{m.model || '—'}</div>
                        </td>
                        <td className="tabular-nums">{num(m.calls)}</td>
                        <td className="tabular-nums">{num(m.failures)}</td>
                        <td className="tabular-nums">{num(m.fallbacks)}</td>
                        <td className="tabular-nums">{num(m.inputTokens)}</td>
                        <td className="tabular-nums">{num(m.outputTokens)}</td>
                        <td className="tabular-nums">{money(m.recalcUsd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
                {Object.keys(d.errors).length > 0 && (
                  <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm">
                    {Object.entries(d.errors).map(([code, n]) => (
                      <li key={code}>
                        <ErrorCodeText code={code} />: <strong className="tabular-nums">{n}</strong>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                <Card>
                  <SectionTitle>{t('admin.usage.byKind')}</SectionTitle>
                  <Table>
                    <thead>
                      <tr>
                        <th>{t('admin.usage.kind')}</th>
                        <th>{t('admin.usage.callsCol')}</th>
                        <th>{t('admin.usage.failures')}</th>
                        <th>{t('admin.usage.perCall')}</th>
                        <th>{t('admin.usage.cost')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {Object.entries(d.byKind).map(([k, v]) => (
                        <tr key={k}>
                          <td>{t(`admin.usage.kinds.${k}`, { defaultValue: k })}</td>
                          <td className="tabular-nums">{num(v.calls)}</td>
                          <td className="tabular-nums">{num(v.failures)}</td>
                          <td className="tabular-nums">{isLlmKind(k) && v.calls > v.failures ? `${num(v.okInputTokens / (v.calls - v.failures))} / ${num(v.okOutputTokens / (v.calls - v.failures))}` : '—'}</td>
                          <td className="tabular-nums">{money(v.recalcUsd)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                </Card>
                <Card>
                  <SectionTitle>{t('admin.usage.byCourse')}</SectionTitle>
                  <Table>
                    <thead>
                      <tr>
                        <th>{t('admin.usage.course')}</th>
                        <th>{t('admin.usage.callsCol')}</th>
                        <th>{t('admin.usage.cost')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.byCourse.map((c) => (
                        <tr key={c.courseId}>
                          <td>{c.code || (c.courseId ? c.courseId : t('admin.usage.noCourse'))}</td>
                          <td className="tabular-nums">{num(c.calls)}</td>
                          <td className="tabular-nums">{money(c.recalcUsd)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                </Card>
                <Card>
                  <SectionTitle>{t('admin.usage.topUsers')}</SectionTitle>
                  <p className="mb-2 text-xs text-muted">{t('admin.usage.topUsersNote')}</p>
                  <Table>
                    <thead>
                      <tr>
                        <th>{t('common.name')}</th>
                        <th>{t('admin.usage.callsCol')}</th>
                        <th>{t('admin.usage.cost')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.topUsers.map((u) => (
                        <tr key={u.uid}>
                          <td>{u.name}</td>
                          <td className="tabular-nums">{num(u.calls)}</td>
                          <td className="tabular-nums">{money(u.costUsd)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                </Card>
              </div>
            </>
          );
        })()
      )}
    </div>
  );
}
