import Anthropic from '@anthropic-ai/sdk';
import type { BetaMessage, MessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { AiOutputError } from './errors.js';
import { ASSESS_JSON_SCHEMA, TURN_JSON_SCHEMA, parseAssessment, parseTurn } from './output.js';
import { PING_PROMPT, buildAssessSystemPrompt, buildAssessUserPrompt, buildConverseSystemPrompt, buildConverseUserPrompt } from './prompts.js';
import type { AiProvider, AssessInput, ConverseInput, TokenCounts, Usage } from './types.js';

/** Models that can hand a declined request to another Claude model on Anthropic's side. */
const SERVER_FALLBACK = new Set(['claude-opus-5-5', 'claude-sonnet-5-5']);

interface RawCounts {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
}

/** Anthropic reports uncached, cached and cache-write tokens separately; the app stores the total. */
function counts(u: RawCounts): TokenCounts {
  const read = u.cache_read_input_tokens ?? 0;
  const write = u.cache_creation_input_tokens ?? 0;
  return { inputTokens: u.input_tokens + read + write, outputTokens: u.output_tokens, cachedInputTokens: read, cacheWriteTokens: write };
}

function usageOf(res: BetaMessage, requested: string): Usage {
  const reasoningTokens = res.usage.output_tokens_details?.thinking_tokens ?? 0;
  const attempts = (res.usage.iterations ?? []).filter((i) => i.type === 'message' || i.type === 'fallback_message');
  // Without a model switch the top-level numbers are the bill.
  if (!attempts.some((i) => i.type === 'fallback_message')) return { ...counts(res.usage), reasoningTokens };
  // With a switch, every attempt is billed at its own model's price.
  const parts = attempts.map((i) => ({ model: i.model ?? requested, ...counts(i) }));
  const sum = (k: 'inputTokens' | 'outputTokens' | 'cachedInputTokens' | 'cacheWriteTokens') => parts.reduce((n, p) => n + (p[k] ?? 0), 0);
  return { inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), cachedInputTokens: sum('cachedInputTokens'), cacheWriteTokens: sum('cacheWriteTokens'), reasoningTokens, parts };
}

const textOf = (res: BetaMessage) => res.content.map((b) => (b.type === 'text' ? b.text : '')).join('');

/** Claude Messages API. Only the dialogue and mission data are sent: no name, e-mail or student code. */
export class AnthropicProvider implements AiProvider {
  readonly name = 'anthropic';

  constructor(
    apiKey: string,
    // Retries are decided by callAi(); the SDK must not add its own.
    private readonly client: { beta: { messages: Pick<Anthropic['beta']['messages'], 'create'> } } = new Anthropic({ apiKey, maxRetries: 0 }),
  ) {}

  private async send(params: MessageCreateParamsNonStreaming, signal?: AbortSignal, noModelFallback = false) {
    const fallback = !noModelFallback && SERVER_FALLBACK.has(params.model as string) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {};
    const res = await this.client.beta.messages.create({ ...params, ...fallback }, { signal });
    const usage = usageOf(res, params.model as string);
    if (res.stop_reason === 'refusal') throw new AiOutputError('The model declined to answer', usage, 'REFUSED');
    if (res.stop_reason === 'max_tokens') throw new AiOutputError('Incomplete AI response (max_tokens)', usage);
    return { text: textOf(res), usage, ...(res.model !== params.model && usage.parts ? { servedModel: res.model as string } : {}) };
  }

  private json(p: { model: string; system: string; user: string; schema: Record<string, unknown>; maxTokens: number; signal?: AbortSignal; noModelFallback?: boolean }) {
    return this.send(
      {
        model: p.model,
        max_tokens: p.maxTokens, // includes thinking tokens
        system: p.system,
        messages: [{ role: 'user', content: p.user }],
        output_config: { format: { type: 'json_schema', schema: p.schema }, effort: 'low' },
      },
      p.signal,
      p.noModelFallback,
    );
  }

  async converse(input: ConverseInput) {
    const { text, ...rest } = await this.json({
      model: input.model,
      system: buildConverseSystemPrompt(input.mission, input.state),
      user: buildConverseUserPrompt(input),
      schema: TURN_JSON_SCHEMA,
      maxTokens: Math.max(2048, input.maxOutputTokens),
      signal: input.signal,
      noModelFallback: input.noModelFallback,
    });
    return { output: parseTurn(text, rest.usage), ...rest };
  }

  async assess(input: AssessInput) {
    const { text, ...rest } = await this.json({
      model: input.model,
      system: buildAssessSystemPrompt(input.mission),
      user: buildAssessUserPrompt(input),
      schema: ASSESS_JSON_SCHEMA,
      maxTokens: Math.max(4096, input.maxOutputTokens),
      signal: input.signal,
      noModelFallback: input.noModelFallback,
    });
    return { output: parseAssessment(text, rest.usage), ...rest };
  }

  async ping(model: string, signal?: AbortSignal) {
    const r = await this.send({ model, max_tokens: 1024, messages: [{ role: 'user', content: PING_PROMPT }], output_config: { effort: 'low' } }, signal);
    return { text: r.text.trim(), usage: r.usage };
  }
}
