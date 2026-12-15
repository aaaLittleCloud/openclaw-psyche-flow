/**
 * openclaw-psyche-flow — shared domain types (no imports, referenced by all modules to avoid cycles).
 *
 * Agent state is the value at agent:<agentId> in openKeyedStoreV2, shape-checked by sanitizeAgentState.
 */
import type { EmotionMap, EmotionCategory, EmotionUpdateCfg } from './emotions.js';
import type { SleepinessCfg } from './energy.js';
import type { ScheduleItem } from './schedule.js';

/** Random event (scheduled mood event). Effect is left to the model; only the trigger + text persist. */
export interface RandomEvent {
  id: string;
  name: string;
  text: string;
  cron: string;
  probability: number;
  cooldownDays: number;
  durationMinutes: number;
  exclusiveGroup: string;
}

/** In-progress event effect. */
export interface ActiveEffect {
  eventId: string;
  id: string;
  name: string;
  text: string;
  endsAt: number;
}

/** A single mood-history entry. */
export interface MoodHistoryEntry {
  at: number;
  reason: string;
}

/** A single buffered exchange awaiting the next emotion update (agent_end appends; emotion update drains). */
export interface PendingExchange {
  at: number;
  text: string;
}

/**
 * Agent-level state (persisted shape, after shape-checking).
 *
 * Runtime fields (version/agentId/updatedAt/sleepiness/sleepinessAt/emotions/
 * lastMoodUpdate/moodHistory/activeEffects/eventLastHit/eventLastMinute/scheduleItems)
 * always exist;
 * "config-override" fields (sleepinessCfg/timezone/budgetChars/refreshMinutes/emotionUpdate/
 * emotionCategories/randomEvents/randomEventsEnabled/voiceOutput) default to
 * not persisted (unset), and only exist after an agent explicitly overrides them via
 * config_set scope=agent; on read, resolveAgentState(state, config) falls back to global values.
 */
export interface AgentState {
  version: 1;
  agentId: string;
  updatedAt: number;
  resetEpoch: number;
  sleepiness: number;
  sleepinessAt: number;
  /** Model-defined per-hour sleepiness rate (negative = recover); holds until the next emotion update. */
  sleepinessRate: number;
  /** Model-defined per-hour activation rate for each non-calm emotion (0..1); calm has no growth (remainder). */
  emotionGrowth: Record<string, number>;
  sleepinessCfg?: SleepinessCfg;
  timezone?: string;
  budgetChars?: number;
  refreshMinutes?: number;
  emotionUpdate?: EmotionUpdateCfg;
  emotions: EmotionMap;
  emotionCategories?: EmotionCategory[];
  lastMoodUpdate: { at: number; reason: string };
  moodHistory: MoodHistoryEntry[];
  pendingExchange: PendingExchange[];
  activeEffects: ActiveEffect[];
  eventLastHit: Record<string, number>;
  eventLastMinute: Record<string, number>;
  scheduleItems: ScheduleItem[];
  randomEvents?: RandomEvent[];
  randomEventsEnabled?: boolean;
  voiceOutput?: boolean;
}

/** Random-event config shape consumed by rollDailyEvents (switch + list). */
export interface RandomEventsConfigLike {
  randomEventsEnabled?: unknown;
  randomEvents?: unknown;
}
