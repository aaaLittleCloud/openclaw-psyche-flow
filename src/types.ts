/**
 * openclaw-psyche-flow — shared domain types (no imports, referenced by all modules to avoid cycles).
 *
 * Agent state is the value at agent:<agentId> in openKeyedStoreV2, shape-checked by sanitizeAgentState.
 */
import type { EmotionMap, EmotionCategory, DeltaId } from './emotions.js';
import type { SleepinessCfg } from './energy.js';
import type { DisgustCfg } from './disgust.js';
import type { ScheduleItem } from './schedule.js';

/** Per-emotion one-shot delta applied when a random event fires (values are added to the distribution). */
export type EmotionDelta = Partial<Record<DeltaId, number>>;

/** Random event (scheduled mood event). A hit applies its deltas to emotion/sleepiness and records its text. */
export interface RandomEvent {
  id: string;
  name: string;
  text: string;
  cron: string;
  probability: number;
  cooldownDays: number;
  durationMinutes: number;
  exclusiveGroup: string;
  /** One-shot additive changes to the 7 non-calm emotions (each −1..1), applied on hit. */
  emotionDelta: EmotionDelta;
  /** One-shot additive sleepiness change (−100..100, negative = more awake), applied on hit. */
  sleepinessDelta: number;
}

/** In-progress event effect. */
export interface ActiveEffect {
  eventId: string;
  id: string;
  name: string;
  text: string;
  endsAt: number;
}

/**
 * Agent-level state (persisted shape, after shape-checking).
 *
 * Runtime fields (version/agentId/updatedAt/sleepiness/sleepinessAt/
 * emotions/activeEffects/eventLastHit/eventLastMinute/scheduleItems)
 * always exist;
 * "config-override" fields (sleepinessCfg/timezone/refreshMinutes/
 * emotionCategories/randomEvents/randomEventsEnabled/voiceOutput/stickersOutput) default to
 * not persisted (unset), and only exist after an agent explicitly overrides them via
 * config_set scope=agent; on read, resolveAgentState(state, config) falls back to global values.
 */
export interface AgentState {
  version: 1;
  agentId: string;
  /** Emotion-decay clock, advanced only by advanceEmotions. */
  updatedAt: number;
  sleepiness: number;
  sleepinessAt: number;
  sleepinessCfg?: SleepinessCfg;
  disgustCfg?: DisgustCfg;
  timezone?: string;
  refreshMinutes?: number;
  emotions: EmotionMap;
  emotionCategories?: EmotionCategory[];
  activeEffects: ActiveEffect[];
  eventLastHit: Record<string, number>;
  eventLastMinute: Record<string, number>;
  scheduleItems: ScheduleItem[];
  randomEvents?: RandomEvent[];
  randomEventsEnabled?: boolean;
  voiceOutput?: boolean;
  stickersOutput?: boolean;
}

/** Random-event config shape consumed by rollDailyEvents (switch + list). */
export interface RandomEventsConfigLike {
  randomEventsEnabled?: unknown;
  randomEvents?: unknown;
}
