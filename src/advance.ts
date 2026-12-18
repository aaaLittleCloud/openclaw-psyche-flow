/**
 * openclaw-psyche-flow — time-driven agent-state advancement chain.
 *
 * Emotion and sleepiness move on independent clocks:
 *  - Every non-calm emotion decays exponentially to ZERO by its own half-life, always, whether or not a
 *    schedule slot is active. Instant changes come only from psyche_feel / event deltas.
 *  - Sleepiness is driven by the active slot's signed rate (positive → 100, negative → 0) and holds
 *    outside slots; random events may apply one-shot deltas, and reply drain is applied at agent_end.
 * Random events then roll (one-shot deltas) and active effects expire. All functions are pure.
 */
import { advanceEmotions } from './emotions.js';
import { sharpenEmotions } from './mood-math.js';
import { advanceSleepiness } from './energy.js';
import { currentActivity } from './schedule.js';
import { rollDailyEvents, expireEvents } from './events.js';
import { resolveAgentState } from './state.js';
import type { AgentState } from './types.js';
import type { ResolvedConfig } from './config.js';
import { laterTimestamp } from './utils.js';

/**
 * Advance emotion shares by half-life decay: every non-calm emotion decays exponentially to ZERO
 * over the elapsed time, calm is the remainder. A one-shot contrast update then splits a near-tie
 * at this shared advancement point so every caller (hooks and views) sees the same settled distribution.
 */
export function advanceEmotionState(
  categories: unknown,
  emotions: unknown,
  updatedAt: unknown,
  now: number,
): Record<string, number> {
  const decayed = advanceEmotions(categories, emotions, updatedAt, now).values;
  return sharpenEmotions(decayed);
}

/**
 * Full advancement (the single entry for before_prompt_build): half-life emotion decay,
 * schedule-driven sleepiness rate, random-event roll (one-shot deltas) and effect expiry. Config-override
 * fields fall back to global config; the returned state preserves the original override/unset shape without
 * materializing fallback values. Sleepiness drain by reply length happens at agent_end, not here.
 */
export function advanceAgentState(
  state: AgentState,
  config: ResolvedConfig,
  now: number,
): AgentState {
  const resolved = resolveAgentState(state, config);
  const items = [...config.scheduleItems, ...state.scheduleItems];

  const act = currentActivity(items, now, resolved.timezone);
  const slot = act.kind === 'item' ? act.item : null;
  const sleepinessRate = slot?.sleepinessRate ?? 0;

  const emotions = advanceEmotionState(
    resolved.emotionCategories, state.emotions, state.updatedAt, now,
  );

  let sleepiness = state.sleepiness;
  if (slot) {
    const dtHours = now > state.sleepinessAt ? (now - state.sleepinessAt) / 3600e3 : 0;
    sleepiness = advanceSleepiness(state.sleepiness, sleepinessRate, dtHours);
  }

  let next: AgentState = {
    ...state,
    emotions,
    updatedAt: laterTimestamp(now, state.updatedAt),
    sleepiness,
    sleepinessAt: laterTimestamp(now, state.sleepinessAt),
  };

  next = rollDailyEvents(
    next,
    { randomEventsEnabled: resolved.randomEventsEnabled, randomEvents: resolved.randomEvents },
    now,
    resolved.timezone,
  );
  next = expireEvents(next, now);
  // Events apply their deltas after the time advance; sharpen once more so a near-tie introduced by
  // an event never reaches storage or any view. Idempotent once the distribution is already split —
  // the second call also finishes the rare case where the exponent cap leaves a very close tie only
  // partially separated after the first call.
  return { ...next, emotions: sharpenEmotions(next.emotions) };
}
