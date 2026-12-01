/**
 * AI model catalogue and price list (USD per 1M tokens).
 *
 * Prices carry the date they take effect, so a future price change can be entered in advance and
 * past usage keeps the price it was recorded with. Review against `sourceUrl` before relying on a figure;
 * the provider's invoice is always the final word.
 */
export const AI_PROVIDERS = ['vertex', 'openai', 'anthropic'] as const;
export type AiProviderId = (typeof AI_PROVIDERS)[number];

export interface TokenPrice {
  input: number;
  output: number;
  cacheRead: number;
  /** 5-minute cache write; equals `input` when the provider does not charge extra. */
  cacheWrite: number;
}

export interface DatedPrice extends TokenPrice {
  /** First day (Vietnam time, YYYYMMDD) the price applies. */
  from: string;
}

export interface AiModelInfo {
  id: string;
  provider: AiProviderId;
  label: string;
  prices: DatedPrice[];
  sourceUrl: string;
  /** Preview / retired models stay priced (old usage) but are flagged in the UI. */
  status: 'stable' | 'preview' | 'retired';
}

const GOOGLE = 'https://aistudio.google.com/docs/pricing';
const OPENAI = 'https://developers.openai.com/api/docs/pricing';
const ANTHROPIC = 'https://platform.claude.com/docs/en/about-claude/pricing';

/** Date on which the list below was checked against the providers' pages. */
export const PRICES_CHECKED_ON = '2026-11-30';

const p = (input: number, output: number, cacheRead: number, cacheWrite = input, from = '20260101'): DatedPrice => ({ from, input, output, cacheRead, cacheWrite });

export const AI_MODELS: readonly AiModelInfo[] = [
  { id: 'gemini-3-flash-preview', provider: 'vertex', label: 'Gemini 3 Flash (preview)', prices: [p(0.5, 3, 0.05)], sourceUrl: GOOGLE, status: 'preview' },
  {
    id: 'gemini-3.8-flash',
    provider: 'vertex',
    label: 'Gemini 3.8 Flash',
    // Introductory price until 31 Dec 2026.
    prices: [p(0.75, 3.75, 0.075), p(1.5, 7.5, 0.15, 1.5, '20270101')],
    sourceUrl: GOOGLE,
    status: 'stable',
  },
  { id: 'gemini-3.5-flash-lite', provider: 'vertex', label: 'Gemini 3.5 Flash-Lite', prices: [p(0.3, 2.5, 0.03)], sourceUrl: GOOGLE, status: 'stable' },
  { id: 'gemini-2.5-flash', provider: 'vertex', label: 'Gemini 2.5 Flash', prices: [p(0.3, 2.5, 0.03)], sourceUrl: GOOGLE, status: 'retired' },
  { id: 'gpt-6-luna', provider: 'openai', label: 'GPT-6 Luna', prices: [p(0.1, 0.5, 0.01, 0.125)], sourceUrl: OPENAI, status: 'stable' },
  { id: 'gpt-6.1-terra', provider: 'openai', label: 'GPT-6.1 Terra', prices: [p(1, 5, 0.05)], sourceUrl: OPENAI, status: 'stable' },
  { id: 'gpt-6.1-sol', provider: 'openai', label: 'GPT-6.1 Sol', prices: [p(2, 10, 0.1)], sourceUrl: OPENAI, status: 'stable' },
  { id: 'claude-opus-5-5', provider: 'anthropic', label: 'Claude Opus 5.5', prices: [p(4, 20, 0.2, 5)], sourceUrl: ANTHROPIC, status: 'stable' },
  { id: 'claude-sonnet-5-5', provider: 'anthropic', label: 'Claude Sonnet 5.5', prices: [p(2, 10, 0.1, 2.5)], sourceUrl: ANTHROPIC, status: 'stable' },
  // Prompts above 100K tokens cost 5x; this game sends about 2K, so only the base price is listed.
  { id: 'claude-haiku-5-5', provider: 'anthropic', label: 'Claude Haiku 5.5', prices: [p(0.1, 0.5, 0.01, 0.125)], sourceUrl: ANTHROPIC, status: 'stable' },
];

export function findModel(id: string): AiModelInfo | undefined {
  return AI_MODELS.find((m) => m.id === id);
}

export function modelsOf(provider: AiProviderId): AiModelInfo[] {
  return AI_MODELS.filter((m) => m.provider === provider);
}

/** List price of a model on a day (YYYYMMDD); undefined when the model is not in the catalogue. */
export function listPrice(modelId: string, day: string): TokenPrice | undefined {
  const m = findModel(modelId);
  if (!m) return undefined;
  const dated = [...m.prices].sort((a, b) => a.from.localeCompare(b.from));
  const hit = dated.filter((x) => x.from <= day).pop() ?? dated[0];
  return hit ? { input: hit.input, output: hit.output, cacheRead: hit.cacheRead, cacheWrite: hit.cacheWrite } : undefined;
}

export interface TokenUsage {
  /** ALL prompt tokens, including cached ones. */
  inputTokens?: number;
  /** ALL billed output tokens, including reasoning/thinking. */
  outputTokens?: number;
  /** Part of inputTokens served from the provider's prompt cache. */
  cachedInputTokens?: number;
  /** Part of inputTokens written to the provider's prompt cache. */
  cacheWriteTokens?: number;
}

export function tokenCost(price: TokenPrice, u: TokenUsage): number {
  const total = u.inputTokens ?? 0;
  const read = Math.min(u.cachedInputTokens ?? 0, total);
  const write = Math.min(u.cacheWriteTokens ?? 0, total - read);
  return ((total - read - write) * price.input + read * price.cacheRead + write * price.cacheWrite + (u.outputTokens ?? 0) * price.output) / 1e6;
}
