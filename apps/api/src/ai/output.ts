import { AiAssessmentOutputSchema, AiTurnOutputSchema, type AiAssessmentOutput, type AiTurnOutput } from '@ecs/shared';
import { AiOutputError } from './errors.js';
import type { Usage } from './types.js';

/* Strict JSON schemas shared by OpenAI and Claude (every property required, nothing extra). */
type Json = Record<string, unknown>;
const str: Json = { type: 'string' };
const bool: Json = { type: 'boolean' };
const list = (items: Json): Json => ({ type: 'array', items });
const obj = (properties: Record<string, Json>): Json => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });

export const TURN_JSON_SCHEMA = obj({
  objectivesEvidence: list(obj({ objectiveId: str, quote: str })),
  needsClarification: bool,
  offTopic: bool,
  inappropriate: bool,
  npcReply: str,
});

const criterion = obj({ score: { type: 'number' }, comment: str, evidenceTurns: list({ type: 'integer' }) });

export const ASSESS_JSON_SCHEMA = obj({
  comprehension: criterion,
  grammar: criterion,
  vocabulary: criterion,
  strengths: list(str),
  improvements: list(str),
  grammarCorrections: list(obj({ original: str, corrected: str, explanation: str })),
  vocabularyToReview: list(obj({ term: str, example: str })),
  listeningTips: list(str),
  nextPractice: list(str),
});

function parse<T>(text: string | undefined | null, usage: Usage, read: (raw: unknown) => T): T {
  if (!text) throw new AiOutputError('Empty AI response', usage);
  try {
    return read(JSON.parse(text));
  } catch (e) {
    // Tokens were billed even though the answer is unusable: keep them with the error.
    throw new AiOutputError(`Invalid AI response (${e instanceof SyntaxError ? 'not JSON' : 'does not match the schema'})`, usage);
  }
}

export const parseTurn = (text: string | undefined | null, usage: Usage): AiTurnOutput => parse(text, usage, (raw) => AiTurnOutputSchema.parse(raw));

const LIMITS = { strengths: 6, improvements: 6, grammarCorrections: 8, vocabularyToReview: 10, listeningTips: 5, nextPractice: 5 } as const;

/** Models sometimes list a correct sentence as a "correction": same text apart from spaces and the kind of apostrophe. */
function changesNothing(c: unknown): boolean {
  const { original, corrected } = (c ?? {}) as Record<string, unknown>;
  const norm = (s: string) => s.replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();
  return typeof original === 'string' && typeof corrected === 'string' && norm(original) === norm(corrected);
}

export const parseAssessment = (text: string | undefined | null, usage: Usage): AiAssessmentOutput =>
  parse(text, usage, (raw) => {
    // Trim arrays to schema limits before strict validation.
    const o = { ...(raw as Record<string, unknown>) };
    if (Array.isArray(o.grammarCorrections)) o.grammarCorrections = o.grammarCorrections.filter((c) => !changesNothing(c));
    for (const [k, n] of Object.entries(LIMITS)) o[k] = Array.isArray(o[k]) ? (o[k] as unknown[]).slice(0, n) : [];
    return AiAssessmentOutputSchema.parse(o);
  });
