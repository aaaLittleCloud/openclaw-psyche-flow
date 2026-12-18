/**
 * PsycheFlow 1.0 — shared domain types (no imports from stateful modules, so no cycles).
 *
 * The persisted agent value at `agent:<agentId>` is `AgentState`. Dynamic state lives in `core`;
 * config overrides, schedule, events and idempotency records sit beside it. Every field has a sanitizer
 * in state.ts; reads never trust the store.
 */
import type { EmotionId, EmotionVector, EmotionDynamicsMap } from './model/emotions.js';
import type { SleepinessCfg, OutputCounts } from './model/sleepiness.js';
import type { IrritationCfg } from './model/irritation.js';
import type { PersonaId } from './model/personas.js';

export type { EmotionId, EmotionVector, EmotionDynamicsMap, SleepinessCfg, IrritationCfg, OutputCounts, PersonaId };

/** A one-shot mood delta from psyche_feel or a random event: −1..1 on any of the eight emotions. */
export type EmotionDelta = Partial<Record<EmotionId, number>>;

/** Schedule entry: weekday (1..7) or date, start/end HH:mm. Drives the homeostatic rate while active. */
export interface ScheduleItem {
  id: string;
  title: string;
  weekday?: number;
  date?: string;
  start: string;
  end: string;
  note: string;
  /** Signed rate per hour: negative → recovery toward 0, positive → pressure toward 100, 0 holds. */
  sleepinessRate: number;
  /** Multiplier on the voice tendency score while active (0..2, default 1). */
  voiceGain?: number;
  /** Multiplier on the sticker tendency score while active (0..2, default 1). */
  stickerGain?: number;
}

/** Random event: cron-triggered, probability-gated one-shot effect with a visible text effect. */
export interface RandomEvent {
  id: string;
  name: string;
  text: string;
  cron: string;
  probability: number;
  cooldownDays: number;
  durationMinutes: number;
  exclusiveGroup: string;
  emotionDelta: EmotionDelta;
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

/** Per-agent config overrides; unset fields fall back to global config. */
export interface AgentOverrides {
  persona?: PersonaId;
  dynamics?: EmotionDynamicsMap;
  sleepinessCfg?: SleepinessCfg;
  irritationCfg?: IrritationCfg;
  timezone?: string;
  refreshMinutes?: number;
  randomEvents?: RandomEvent[];
  randomEventsEnabled?: boolean;
  voiceOutput?: boolean;
  stickersOutput?: boolean;
}

/** Random-event roll config (switch + list), read from effective config. */
export interface RandomEventsConfigLike {
  randomEventsEnabled?: unknown;
  randomEvents?: unknown;
}

/** Persisted agent state. `core` is the dynamic model; the rest is config and runtime bookkeeping. */
export interface AgentState {
  version: 2;
  agentId: string;
  core: {
    logits: EmotionVector;
    S: number;
    irritation: number;
    updatedAt: number;
    sleepinessAt: number;
    irritationAt: number;
  };
  /** Recent runIds for agent_end idempotency (persisted, bounded FIFO). */
  recentRuns: string[];
  activeEffects: ActiveEffect[];
  eventLastHit: Record<string, number>;
  eventLastMinute: Record<string, number>;
  scheduleItems: ScheduleItem[];
  overrides: AgentOverrides;
}
