/**
 * openclaw-psyche-flow — time-driven agent-state advancement chain.
 *
 * Emotion and sleepiness are judged per-emotion, not per-slot:
 *  - Emotion shares with a target in the active slot approach that target exponentially; every other
 *    non-calm emotion keeps decaying by its own half-life (a slot does not freeze untargeted emotions).
 *  - Sleepiness approaches its scheduled target when the slot defines one and otherwise holds;
 *    random events may apply one-shot deltas, and reply drain is applied separately at agent_end.
 * Random events then roll (one-shot deltas) and active effects expire. All functions are pure.
 */
import { advanceEmotions } from './emotions.js';
import { approachEmotions, mergeEmotionRegimes } from './mood-math.js';
import { approachSleepiness } from './energy.js';
import { currentActivity } from './schedule.js';
import { rollDailyEvents, expireEvents } from './events.js';
import { resolveAgentState } from './state.js';
import type { AgentState } from './types.js';
import type { ResolvedConfig } from './config.js';

/**
 * Advance emotion shares with per-emotion regimes: targeted emotions approach their scheduled
 * target; untargeted non-calm emotions decay by their own half-life over the same elapsed time.
 * With no targets at all this reduces to plain half-life decay.
 */
export function advanceEmotionState(
  categories: unknown,
  emotions: unknown,
  slotTargets: unknown,
  tauHours: number,
  updatedAt: unknown,
  now: number,
): Record<string, number> {
  const targets = (slotTargets && typeof slotTargets === 'object' && !Array.isArray(slotTargets))
    ? slotTargets as Record<string, number> : null;
  const dtHours = now > Number(updatedAt) ? (now - Number(updatedAt)) / 3600e3 : 0;
  const decayed = advanceEmotions(categories, emotions, updatedAt, now).values;
  if (!targets || Object.keys(targets).length === 0) return decayed;
  const approached = approachEmotions(emotions, targets, dtHours, tauHours);
  return mergeEmotionRegimes(approached, decayed, targets);
}

/**
 * Full advancement (the single entry for before_prompt_build): schedule-driven approach or decay,
 * random-event roll (one-shot deltas) and effect expiry. Config-override fields fall back to global
 * config; the returned state preserves the original override/unset shape without materializing fallback
 * values. Sleepiness drain by reply length happens at agent_end, not here.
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
  const emotionTargets = slot?.emotionTargets ?? null;
  const hasSleepinessTarget = slot !== null
    && slot.sleepinessTarget !== undefined && slot.sleepinessTarget !== null;
  const tau = slot?.tauHours ?? 2;

  const emotions = advanceEmotionState(
    resolved.emotionCategories, state.emotions, emotionTargets, tau, state.updatedAt, now,
  );

  let sleepiness = state.sleepiness;
  if (hasSleepinessTarget) {
    const dtHours = now > state.sleepinessAt ? (now - state.sleepinessAt) / 3600e3 : 0;
    sleepiness = approachSleepiness(state.sleepiness, slot!.sleepinessTarget, dtHours, tau);
  }

  let next: AgentState = {
    ...state,
    emotions,
    updatedAt: now > Number(state.updatedAt) ? now : Number(state.updatedAt),
    sleepiness,
    sleepinessAt: now > state.sleepinessAt ? now : state.sleepinessAt,
  };

  next = rollDailyEvents(
    next,
    { randomEventsEnabled: resolved.randomEventsEnabled, randomEvents: resolved.randomEvents },
    now,
    resolved.timezone,
  );
  next = expireEvents(next, now);
  return next;
}
