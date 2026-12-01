import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api } from '../../api/client';
import type { ClassCost } from '../../api/types';
import { formatUsd } from '../../lib/format';
import { Card, ErrorBox, ProgressBar, SectionTitle, Skeleton, StatCard } from '../../components/ui';
import { money, num, vnd } from '../admin/aiShared';

/** What the class has cost this month. Read only. */
export function ClassCostCard({ id }: { id: string }) {
  const { t } = useTranslation();
  const q = useQuery({ queryKey: ['teacher-class-cost', id], queryFn: () => api.get<ClassCost>(`/api/teacher/classes/${id}/cost`) });
  const d = q.data;
  const ratio = d?.budgetUsd ? d.countedUsd / d.budgetUsd : null;
  return (
    <Card>
      <SectionTitle>
        {t('teacher.cost.title')} {d && `(${d.month.slice(4)}/${d.month.slice(0, 4)})`}
      </SectionTitle>
      {q.isError ? (
        <ErrorBox error={q.error} onRetry={() => void q.refetch()} />
      ) : !d ? (
        <Skeleton className="h-20" />
      ) : (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatCard label={t('teacher.cost.total')} value={money(d.totalUsd)} hint={vnd(d.totalUsd, d.usdToVnd) ?? undefined} />
            <StatCard label={t('platform.llm')} value={money(d.llmUsd)} />
            <StatCard label={t('platform.speech')} value={money(d.sttUsd + d.ttsUsd)} />
            <StatCard label={t('platform.games')} value={num(d.sessions)} hint={d.costPerSession !== null ? t('platform.perGame', { cost: money(d.costPerSession) }) : undefined} />
          </div>
          {ratio !== null && (
            <div>
              <div className="mb-1 text-sm">{t('teacher.cost.budget', { used: money(d.countedUsd), budget: formatUsd(d.budgetUsd!) })}</div>
              <ProgressBar value={Math.min(ratio, 1)} max={1} tone={ratio >= 1 ? 'danger' : ratio >= 0.8 ? 'warn' : 'primary'} label={t('teacher.cost.title')} />
              {ratio >= 1 && d.blocks && <p className="mt-1 text-sm font-semibold text-danger">⛔ {t('teacher.cost.stopped')}</p>}
            </div>
          )}
          <p className="text-xs text-muted">{t('teacher.cost.note')}</p>
        </div>
      )}
    </Card>
  );
}
