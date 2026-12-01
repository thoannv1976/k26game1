import type { AiAssessmentOutput, AiTurnOutput, Level, MissionContent, ScenarioState } from '@ecs/shared';

export interface TokenCounts {
  /** ALL prompt tokens, including cached ones. */
  inputTokens: number;
  /** ALL billed output tokens, including reasoning/thinking. */
  outputTokens: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  /** Part of outputTokens spent on reasoning (information only). */
  reasoningTokens?: number;
}

export interface Usage extends TokenCounts {
  /** Set when more than one model was billed (server-side model fallback); the parts add up to the totals. */
  parts?: ({ model: string } & TokenCounts)[];
}

export interface HistoryLine {
  speaker: 'npc' | 'student' | 'system';
  text: string;
}

export interface ConverseInput {
  mission: MissionContent;
  state: ScenarioState;
  level: Level;
  history: HistoryLine[];
  studentText: string;
  model: string;
  temperature: number;
  maxOutputTokens: number;
  signal?: AbortSignal;
  /** Measure this model only: no server-side switch to another model. */
  noModelFallback?: boolean;
}

export interface AssessInput {
  mission: MissionContent;
  level: Level;
  transcript: { seq: number; speaker: 'npc' | 'student'; text: string; mode: string }[];
  objectivesSummary: string;
  model: string;
  maxOutputTokens: number;
  signal?: AbortSignal;
  /** Measure this model only: no server-side switch to another model. */
  noModelFallback?: boolean;
}

export interface AiResult<T> {
  output: T;
  usage: Usage;
  /** Model that actually answered, when the provider switched models. */
  servedModel?: string;
}

export interface AiProvider {
  readonly name: string;
  converse(input: ConverseInput): Promise<AiResult<AiTurnOutput>>;
  assess(input: AssessInput): Promise<AiResult<AiAssessmentOutput>>;
  /** Small connectivity check used by the admin health endpoint. */
  ping(model: string, signal?: AbortSignal): Promise<{ text: string; usage: Usage }>;
}
