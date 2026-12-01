import OpenAI from 'openai';
import type { Response } from 'openai/resources/responses/responses';
import { AiOutputError } from './errors.js';
import { ASSESS_JSON_SCHEMA, TURN_JSON_SCHEMA, parseAssessment, parseTurn } from './output.js';
import { PING_PROMPT, buildAssessSystemPrompt, buildAssessUserPrompt, buildConverseSystemPrompt, buildConverseUserPrompt } from './prompts.js';
import type { AiProvider, AssessInput, ConverseInput, Usage } from './types.js';

function usageOf(res: Response): Usage {
  return {
    inputTokens: res.usage?.input_tokens ?? 0,
    outputTokens: res.usage?.output_tokens ?? 0,
    cachedInputTokens: res.usage?.input_tokens_details?.cached_tokens ?? 0,
    cacheWriteTokens: res.usage?.input_tokens_details?.cache_write_tokens ?? 0,
    reasoningTokens: res.usage?.output_tokens_details?.reasoning_tokens ?? 0,
  };
}

/** OpenAI Responses API. Only the dialogue and mission data are sent: no name, e-mail or student code. */
export class OpenAiProvider implements AiProvider {
  readonly name = 'openai';

  constructor(
    apiKey: string,
    // Retries are decided by callAi(); the SDK must not add its own.
    private readonly client: Pick<OpenAI, 'responses'> = new OpenAI({ apiKey, maxRetries: 0 }),
  ) {}

  private async json(p: { model: string; system: string; user: string; schemaName: string; schema: Record<string, unknown>; maxTokens: number; signal?: AbortSignal }) {
    const res = await this.client.responses.create(
      {
        model: p.model,
        instructions: p.system,
        input: p.user,
        max_output_tokens: p.maxTokens, // includes reasoning tokens
        reasoning: { effort: 'low' },
        text: { format: { type: 'json_schema', name: p.schemaName, schema: p.schema, strict: true } },
        store: false,
      },
      { signal: p.signal },
    );
    const usage = usageOf(res);
    for (const item of res.output) {
      if (item.type === 'message' && item.content.some((c) => c.type === 'refusal')) throw new AiOutputError('The model declined to answer', usage, 'REFUSED');
    }
    if (res.status === 'incomplete') {
      const filtered = res.incomplete_details?.reason === 'content_filter';
      throw new AiOutputError(`Incomplete AI response (${res.incomplete_details?.reason ?? 'unknown'})`, usage, filtered ? 'REFUSED' : 'BAD_OUTPUT');
    }
    return { text: res.output_text, usage };
  }

  async converse(input: ConverseInput) {
    const r = await this.json({
      model: input.model,
      system: buildConverseSystemPrompt(input.mission, input.state),
      user: buildConverseUserPrompt(input),
      schemaName: 'npc_turn',
      schema: TURN_JSON_SCHEMA,
      maxTokens: Math.max(2048, input.maxOutputTokens),
      signal: input.signal,
    });
    return { output: parseTurn(r.text, r.usage), usage: r.usage };
  }

  async assess(input: AssessInput) {
    const r = await this.json({
      model: input.model,
      system: buildAssessSystemPrompt(input.mission),
      user: buildAssessUserPrompt(input),
      schemaName: 'assessment',
      schema: ASSESS_JSON_SCHEMA,
      maxTokens: Math.max(4096, input.maxOutputTokens),
      signal: input.signal,
    });
    return { output: parseAssessment(r.text, r.usage), usage: r.usage };
  }

  async ping(model: string, signal?: AbortSignal) {
    const res = await this.client.responses.create({ model, input: PING_PROMPT, max_output_tokens: 256, reasoning: { effort: 'low' }, store: false }, { signal });
    return { text: res.output_text.trim(), usage: usageOf(res) };
  }
}
