/**
 * openclaw-psyche-flow — time-driven agent-state advancement chain.
 *
 * Order: advanceEmotions (exponential decay) → applyEmotionGrowth (model-reported logistic growth)
 * → advanceSleepiness (reported rate via state.sleepinessRate) → rollDailyEvents (trigger, text and
 * one-shot deltas on hit) → expireEvents (effect expiry). All functions return a new state and never
 * mutate the input.
 */
import { advanceEmotions, applyEmotionGrowth } from './emotions.js';
import { advanceSleepiness } from './energy.js';
import { rollDailyEvents, expireEvents } from './events.js';
import { resolveAgentState } from './state.js';
import type { AgentState } from './types.js';
import type { ResolvedConfig } from './config.js';

/**
 * Full advancement (the single entry for before_prompt_build):
 * emotion decay + reported growth + reported sleepiness rate + random-event roll (with one-shot deltas)
 * + effect expiry. Config-override fields fall back to global config via resolveAgentState; the returned
 * state preserves the original override/unset shape (`...state` passthrough) without materializing
 * fallback values as explicit overrides.
 */
export function advanceAgentState(
  state: AgentState,
  config: ResolvedConfig,
  now: number,
): AgentState {
  const resolved = resolveAgentState(state, config);

  // Emotion: exponential decay by half-life, then logistic growth from the model's per-hour
  // activation rates (state.emotionGrowth). calm has no growth parameter and is the remainder.
  const advM = advanceEmotions(resolved.emotionCategories, resolved.emotions, state.updatedAt, now);
  const dtHours = now > state.updatedAt ? (now - state.updatedAt) / 3600e3 : 0;
  const grown = applyEmotionGrowth(advM.values, state.emotionGrowth, dtHours);

  // Sleepiness: the agent-reported rate (state.sleepinessRate) is integrated linearly over time.
  const advE = advanceSleepiness(state, now);

  let next: AgentState = {
    ...state,
    emotions: grown,
    updatedAt: advM.updatedAt,
    sleepiness: advE.sleepiness,
    sleepinessAt: advE.sleepinessAt,
  };

  // Random events: agent-level switch and list (trigger, text and one-shot deltas applied on hit).
  next = rollDailyEvents(
    next,
    { randomEventsEnabled: resolved.randomEventsEnabled, randomEvents: resolved.randomEvents },
    now,
    resolved.timezone,
  );
  next = expireEvents(next, now);
  return next;
}
