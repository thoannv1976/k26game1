import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { AiChoice } from '@ecs/shared';
import { api } from '../../api/client';
import type { AiBenchmarks, BenchmarkRunView } from '../../api/types';
import { errorMessage, validationIssues } from '../../i18n/errors';
import { downloadBlob, formatDate } from '../../lib/format';
import { Alert, Badge, Button, Card, Checkbox, ConfirmModal, EmptyState, ErrorBox, PageSkeleton, ProgressBar, SectionTitle, Table } from '../../components/ui';
import { ErrorCodeText, money, num, providerLabel } from './aiShared';

const keyOf = (c: AiChoice) => `${c.provider}~${c.model}`;
const pct = (x: number | null) => (x === null ? '—' : `${Math.round(x * 100)}%`);
const sec = (ms: number | null) => (ms === null ? '—' : `${(ms / 1000).toFixed(1)} s`);
const score = (x: number | null) => (x === null ? '—' : x.toFixed(1));

function RunResults({ run }: { run: BenchmarkRunView }) {
  const { t } = useTranslation();
  return (
    <Table>
      <thead>
        <tr>
          <th>{t('admin.compare.model')}</th>
          <th>{t('admin.bench.valid')}</th>
          <th>{t('admin.bench.objectives')}</th>
          <th>{t('admin.bench.falseCredits')}</th>
          <th>{t('admin.bench.latency')}</th>
          <th>{t('admin.bench.perTurn')}</th>
          <th>{t('admin.bench.perGrading')}</th>
          <th>{t('admin.bench.scores')}</th>
          <th>{t('admin.bench.total')}</th>
        </tr>
      </thead>
      <tbody>
        {run.summary.map((s) => (
          <tr key={keyOf(s)}>
            <td>
              <span className="font-semibold">{s.label}</span> {s.baseline && <Badge tone="primary">{t('admin.bench.baseline')}</Badge>}
              <div className="text-xs text-muted">{providerLabel(s.provider)}</div>
              {Object.entries(s.errors).map(([code, n]) => (
                <div key={code} className="text-xs">
                  ⚠️ <ErrorCodeText code={code} />: {n}
                </div>
              ))}
            </td>
            <td className="tabular-nums">
              {pct(s.validRate)}
              <div className="text-xs text-muted">
                {s.ok}/{s.calls}
              </div>
            </td>
            <td className="tabular-nums">{pct(s.objectivesFound)}</td>
            <td className="tabular-nums">{s.negatives > 0 ? `${s.falseCredits}/${s.negatives}` : '—'}</td>
            <td className="tabular-nums">
              {sec(s.medianLatencyMs)}
              <div className="text-xs text-muted">{t('admin.bench.max', { value: sec(s.maxLatencyMs) })}</div>
            </td>
            <td className="tabular-nums">{s.costPerTurn === null ? '—' : money(s.costPerTurn)}</td>
            <td className="tabular-nums">{s.costPerGrading === null ? '—' : money(s.costPerGrading)}</td>
            <td className="tabular-nums">
              {score(s.scoreStrong)} / {score(s.scoreWeak)}
              {s.scoreGap !== null && <div className="text-xs text-muted">{t('admin.bench.gap', { value: `${s.scoreGap > 0 ? '+' : ''}${s.scoreGap.toFixed(1)}` })}</div>}
            </td>
            <td className="tabular-nums">
              {money(s.costUsd)}
              <div className="text-xs text-muted">
                {num(s.inputTokens)} / {num(s.outputTokens)}
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

/** Measured comparison: the browser asks the server for one call at a time; the server enforces the cost limit. */
export function BenchmarkCard() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['admin-ai-benchmarks'], queryFn: () => api.get<AiBenchmarks>('/api/admin/ai-benchmarks') });
  const [chosen, setChosen] = useState<string[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState<BenchmarkRunView | null>(null);
  const [error, setError] = useState<unknown>(null);
  const stop = useRef(false);
  useEffect(
    () => () => {
      stop.current = true; // leaving the page pauses the run; it can be continued later
    },
    [],
  );

  const drive = async (first: BenchmarkRunView) => {
    setBusy(true);
    setError(null);
    stop.current = false;
    let run = first;
    setLive(run);
    try {
      while (run.status === 'running' && !stop.current) {
        run = (await api.post<{ run: BenchmarkRunView }>(`/api/admin/ai-benchmarks/${run.id}/step`)).run;
        setLive(run);
      }
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
      setLive(null);
      void qc.invalidateQueries({ queryKey: ['admin-ai-benchmarks'] });
    }
  };

  const startRun = async (models: AiChoice[], confirmedUsd: number) => {
    setConfirm(false);
    setError(null);
    setBusy(true);
    try {
      const { run } = await api.post<{ run: BenchmarkRunView }>('/api/admin/ai-benchmarks', { models, confirmedUsd });
      await drive(run);
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  };

  const cancel = async (id: string) => {
    stop.current = true;
    try {
      await api.post(`/api/admin/ai-benchmarks/${id}/cancel`);
    } catch (e) {
      setError(e);
    }
    void qc.invalidateQueries({ queryKey: ['admin-ai-benchmarks'] });
  };

  const exportCsv = async (run: BenchmarkRunView) => {
    try {
      downloadBlob(await api.blob(`/api/admin/ai-benchmarks/${run.id}/csv`), `ai-comparison-${run.createdAt.slice(0, 10)}.csv`);
    } catch (e) {
      setError(e);
    }
  };

  if (q.isPending) return <PageSkeleton />;
  if (q.isError) return <ErrorBox error={q.error} onRetry={() => void q.refetch()} />;
  const { options, runs } = q.data;
  const selected = options.models.filter((m) => chosen.includes(keyOf(m)));
  const estimate = selected.reduce((n, m) => n + m.estimateUsd, 0);
  const tooMuch = estimate > options.capUsd;
  const unfinished = runs.find((r) => r.status === 'running');
  const canStart = selected.length >= options.minModels && selected.length <= options.maxModels && !tooMuch && !unfinished && !busy;
  const shown = live ? [live, ...runs.filter((r) => r.id !== live.id)] : runs;

  return (
    <Card>
      <SectionTitle>{t('admin.bench.title')}</SectionTitle>
      <p className="mb-3 text-sm text-muted">{t('admin.bench.intro', { samples: options.samples, cap: options.capUsd.toFixed(2) })}</p>
      <fieldset disabled={busy} className="grid grid-cols-1 gap-x-6 sm:grid-cols-2">
        <legend className="mb-1 text-sm font-semibold">{t('admin.bench.choose', { min: options.minModels, max: options.maxModels })}</legend>
        {options.models.map((m) => (
          <Checkbox
            key={keyOf(m)}
            disabled={!m.configured || (!chosen.includes(keyOf(m)) && selected.length >= options.maxModels)}
            checked={chosen.includes(keyOf(m))}
            onChange={(e) => setChosen(e.target.checked ? [...chosen, keyOf(m)] : chosen.filter((k) => k !== keyOf(m)))}
            label={
              <>
                {m.label} <span className="text-xs text-muted">{m.configured ? `≈ ${money(m.estimateUsd)}` : t('admin.ai.notConfigured')}</span>
              </>
            }
          />
        ))}
      </fieldset>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button onClick={() => setConfirm(true)} disabled={!canStart} loading={busy}>
          ▶ {t('admin.bench.start')}
        </Button>
        <span className="text-sm">{t('admin.bench.estimate', { cost: money(estimate), cap: options.capUsd.toFixed(2) })}</span>
      </div>
      {tooMuch && (
        <Alert tone="danger" className="mt-3">
          {t('admin.bench.tooMuch')}
        </Alert>
      )}
      {unfinished && !busy && (
        <Alert className="mt-3">
          <div className="flex flex-wrap items-center gap-3">
            {t('admin.bench.unfinished', { done: unfinished.next, total: unfinished.total })}
            <Button size="sm" onClick={() => void drive(unfinished)}>
              {t('admin.bench.resume')}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => void cancel(unfinished.id)}>
              {t('admin.bench.cancel')}
            </Button>
          </div>
        </Alert>
      )}
      {Boolean(error) && (
        <Alert tone="danger" className="mt-3">
          {errorMessage(t, error)}
          {validationIssues(error).map((i, n) => (
            <div key={n} className="text-xs">
              {i.message}
            </div>
          ))}
        </Alert>
      )}
      {live && (
        <div className="mt-4 space-y-2" role="status">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span>{t('admin.bench.progress', { done: live.next, total: live.total, cost: money(live.spentUsd), cap: live.capUsd.toFixed(2) })}</span>
            <Button size="sm" variant="secondary" onClick={() => void cancel(live.id)}>
              {t('admin.bench.cancel')}
            </Button>
          </div>
          <ProgressBar value={live.next} max={live.total} label={t('admin.bench.title')} />
        </div>
      )}
      <div className="mt-6 space-y-6">
        {shown.length === 0 && <EmptyState icon="🧪" title={t('admin.bench.empty')} />}
        {shown.map((r) => (
          <section key={r.id}>
            <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
              <span className="font-semibold">{formatDate(r.createdAt, i18n.language, true)}</span>
              <Badge tone={r.status === 'done' ? 'success' : r.status === 'capped' ? 'warn' : 'neutral'}>{t(`admin.bench.status.${r.status}`)}</Badge>
              <span>
                {r.next}/{r.total} · {money(r.spentUsd)}
              </span>
              <Button size="sm" variant="secondary" onClick={() => void exportCsv(r)}>
                ⬇ CSV
              </Button>
            </div>
            <RunResults run={r} />
          </section>
        ))}
      </div>
      <p className="mt-3 text-xs text-muted">{t('admin.bench.note', { samples: options.samples })}</p>
      <ConfirmModal open={confirm} onClose={() => setConfirm(false)} onConfirm={() => void startRun(selected.map(({ provider, model }) => ({ provider, model })), estimate)} title={t('admin.bench.confirmTitle')} confirmLabel={t('admin.bench.start')}>
        {t('admin.bench.confirmBody', { count: selected.length, calls: options.samples * selected.length, cost: money(estimate), cap: options.capUsd.toFixed(2) })}
      </ConfirmModal>
    </Card>
  );
}
