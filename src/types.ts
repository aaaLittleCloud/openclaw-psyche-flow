/**
 * Shared domain types (no imports from stateful modules, so no cycles).
 *
 * The persisted agent value at `agent:<agentId>` is `AgentState`. Dynamic state lives in `core`;
 * config overrides, schedule, events and idempotency records sit beside it. Every field has a sanitizer
 * in state.ts; reads never trust the store.
 */
import type { EmotionId, CoreState } from './core/index.js';
import type { BridgeRuntimeState } from './bridge/index.js';

export type { EmotionId };
export type { CoreState, BridgeRuntimeState };

/** A one-shot mood delta from psyche_feel or a random event: −1..1 on any of the eight emotions. */
export type EmotionDelta = Partial<Record<EmotionId, number>>;

import type { ActivityKind } from './bridge/activity.js';

/** Schedule entry: weekday (1..7) or date, start/end HH:mm. Declares WHAT the agent is doing. */
export interface ScheduleItem {
  id: string;
  title: string;
  weekday?: number;
  date?: string;
  start: string;
  end: string;
  note: string;
  /** Behaviourally observable activity type; the bridge maps it to the lawful core channels. */
  kind: ActivityKind;
  /** Cue strength / mental load of this activity in 0..1 (default 1). */
  intensity?: number;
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

/**
 * Per-agent config overrides; unset fields fall back to global config.
 * Model fields carry the CORE's names (personality / affect / sleep / friction);
 * the old persona / affectCfg / sleepinessCfg / irritationCfg names are gone.
 */
export interface AgentOverrides {
  personality?: unknown;
  dynamics?: unknown;
  affect?: unknown;
  sleep?: unknown;
  friction?: unknown;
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

/**
 * Persisted agent state, version 4.
 * `core` is the scientific CoreState (no host vocabulary); `bridge` holds the
 * adapter's runtime (circadian phase + habituation). v2/v3 records are migrated
 * by the core sanitizer on read — no parallel translation layer is kept.
 */
export interface AgentState {
  version: 4;
  agentId: string;
  core: CoreState;
  bridge: BridgeRuntimeState;
  /** Recent runIds for agent_end idempotency (persisted, bounded FIFO). */
  recentRuns: string[];
  activeEffects: ActiveEffect[];
  eventLastHit: Record<string, number>;
  eventLastMinute: Record<string, number>;
  scheduleItems: ScheduleItem[];
  overrides: AgentOverrides;
}
