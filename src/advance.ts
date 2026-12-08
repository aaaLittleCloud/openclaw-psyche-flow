/**
 * openclaw-psyche-flow — time-driven agent-state advancement chain (aligned with DSH's index.js provider).
 *
 * Original order: advanceEmotions (decay) → advanceSleepiness (drain)
 * → applyActivityEmotionDrift (activity emotion drift, elapsedHours from pre-advance updatedAt)
 * → rollDailyEvents (random-event roll, agent-level switch/list) → expireEvents (effect expiry).
 * All functions return a new state and never mutate the input.
 */
import { advanceEmotions, blendToward } from './emotions.js';
import { advanceSleepiness } from './energy.js';
import { currentActivity, type ScheduleItem } from './schedule.js';
import { rollDailyEvents, expireEvents } from './events.js';
import { resolveAgentState } from './state.js';
import type { AgentState } from './types.js';
import type { ResolvedConfig } from './config.js';

/**
 * Schedule-type emotion drift (SCHEDULE-TYPES §2/§4): when the current activity item has a non-null
 * emotionBias in scheduleTypes, the emotion distribution drifts toward the bias at a 0.20/hour blend
 * rate (coefficient clamped ≤0.8); no drift when elapsedHours≤0. prevUpdatedAt is the pre-advance
 * updatedAt (passed by the caller).
 */
export function applyActivityEmotionDrift(
  state: AgentState,
  now: number,
  prevUpdatedAt: number,
  scheduleItems: ScheduleItem[],
  scheduleTypes: ResolvedConfig['scheduleTypes'],
  timezone: string,
): AgentState {
  try {
    const activity = currentActivity(scheduleItems, now, timezone);
    if (!activity || activity.kind !== 'item') return state;
    const typeDef = scheduleTypes.find((def) => def.id === activity.item.type);
    if (!typeDef || !typeDef.emotionBias || typeof typeDef.emotionBias !== 'object') return state;
    const elapsedHours = (now - prevUpdatedAt) / 3600e3;
    if (!(elapsedHours > 0)) return state;
    return {
      ...state,
      emotions: blendToward(state.emotions, typeDef.emotionBias, Math.min(0.8, 0.2 * elapsedHours)),
    };
  } catch {
    return state;
  }
}

/**
 * Full advancement (the single entry for provider / before_prompt_build):
 * emotion decay + sleepiness drain + activity drift + random-event roll (agent-level override,
 * global fallback) + effect expiry. Config-override fields fall back to global config via
 * resolveAgentState; the returned state preserves the original override/unset shape
 * (`...state` passthrough) without materializing fallback values as explicit overrides.
 */
export function advanceAgentState(
  state: AgentState,
  config: ResolvedConfig,
  scheduleItems: ScheduleItem[],
  now: number,
): AgentState {
  const resolved = resolveAgentState(state, config);
  const prevUpdatedAt = Number.isFinite(state.updatedAt) ? state.updatedAt : now;

  const advM = advanceEmotions(resolved.emotionCategories, resolved.emotions, state.updatedAt, now);
  const advE = advanceSleepiness(state, resolved.sleepinessCfg, scheduleItems, now, resolved.timezone, resolved.scheduleTypes);

  let next: AgentState = {
    ...state,
    emotions: advM.values,
    updatedAt: advM.updatedAt,
    sleepiness: advE.sleepiness,
    sleepinessAt: advE.sleepinessAt,
  };

  next = applyActivityEmotionDrift(next, now, prevUpdatedAt, scheduleItems, resolved.scheduleTypes, resolved.timezone);

  // Random events: agent-level switch and list (override the global config template values).
  next = rollDailyEvents(
    next,
    { randomEventsEnabled: resolved.randomEventsEnabled, randomEvents: resolved.randomEvents },
    now,
    resolved.timezone,
  );
  next = expireEvents(next, now);
  return next;
}
