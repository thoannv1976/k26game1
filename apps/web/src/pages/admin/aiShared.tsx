import { useTranslation } from 'react-i18next';
import { Button, Field, Input } from '../../components/ui';
import { formatUsd } from '../../lib/format';

/** Small amounts matter here: one AI turn costs a fraction of a cent. */
export function money(usd: number): string {
  return usd !== 0 && Math.abs(usd) < 0.01 ? `$${usd.toFixed(6)}` : formatUsd(usd);
}

export function vnd(usd: number, rate: number): string | null {
  return rate > 0 ? `≈ ${Math.round(usd * rate).toLocaleString('vi-VN')} ₫` : null;
}

export const num = (n: number) => Math.round(n).toLocaleString();

export interface Period {
  from: string; // YYYYMMDD
  to: string;
}

const pad = (n: number) => String(n).padStart(2, '0');
const key = (d: Date) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
const dash = (k: string) => `${k.slice(0, 4)}-${k.slice(4, 6)}-${k.slice(6, 8)}`;
const toDate = (k: string) => new Date(Number(k.slice(0, 4)), Number(k.slice(4, 6)) - 1, Number(k.slice(6, 8)));

export function monthPeriod(offset = 0, now = new Date()): Period {
  return { from: key(new Date(now.getFullYear(), now.getMonth() + offset, 1)), to: key(new Date(now.getFullYear(), now.getMonth() + offset + 1, 0)) };
}

export function daysOf(p: Period): string[] {
  const out: string[] = [];
  for (let d = toDate(p.from); key(d) <= p.to && out.length < 100; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) out.push(key(d));
  return out;
}

export function PeriodFields({ value, onChange }: { value: Period; onChange: (p: Period) => void }) {
  const { t } = useTranslation();
  return (
    <>
      <Field label={t('admin.usage.from')} className="w-40">
        {(id) => <Input id={id} type="date" value={dash(value.from)} max={dash(value.to)} onChange={(e) => e.target.value && onChange({ ...value, from: e.target.value.replace(/-/g, '') })} />}
      </Field>
      <Field label={t('admin.usage.to')} className="w-40">
        {(id) => <Input id={id} type="date" value={dash(value.to)} min={dash(value.from)} onChange={(e) => e.target.value && onChange({ ...value, to: e.target.value.replace(/-/g, '') })} />}
      </Field>
      <div className="flex gap-2">
        <Button variant="secondary" size="sm" onClick={() => onChange(monthPeriod(0))}>
          {t('admin.usage.thisMonth')}
        </Button>
        <Button variant="secondary" size="sm" onClick={() => onChange(monthPeriod(-1))}>
          {t('admin.usage.lastMonth')}
        </Button>
      </div>
    </>
  );
}

export const PROVIDER_LABEL: Record<string, string> = { vertex: 'Google Gemini', openai: 'OpenAI (ChatGPT)', anthropic: 'Anthropic (Claude)', google: 'Google Speech' };
export const providerLabel = (id: string) => PROVIDER_LABEL[id] ?? id;

/** Explains an error code in plain words; unknown codes are shown as they are. */
export function ErrorCodeText({ code }: { code: string }) {
  const { t } = useTranslation();
  return <>{t(`admin.aiErrors.${code}`, { defaultValue: code })}</>;
}
