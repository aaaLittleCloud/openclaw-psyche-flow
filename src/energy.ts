/**
 * openclaw-psyche-flow — sleepiness model (ported from DSH lib/energy.mjs, UNIFIED-SLEEPINESS §1/§2 revised).
 *
 * A single sleepiness variable (0 = fully awake, 100 = exhausted), non-decreasing except during
 * sleep/rest: during an activity it changes by the schedule type's sleepinessPerHour (sleep/rest
 * decrease, work/sport etc. increase); with no activity or normal it slowly rises by idlePerHour
 * (default +2/h); replies add sleepiness per character. No convergence term. Pure functions:
 * advanceSleepiness returns {sleepiness, sleepinessAt}, drainForReply returns the new value.
 */
import { clamp } from './utils.js';
import { currentActivity, type ScheduleType } from './schedule.js';

/** Numeric field: non-finite falls back to default, otherwise clamped to [min,max]. */
function num(v: unknown, def: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return clamp(n, min, max);
}

/** Sleepiness config. */
export interface SleepinessCfg {
  drainPerReplyChar: number;
  idlePerHour: number;
}

/** Schedule type definition (hourly sleepiness rate + emotion bias). */
export interface ScheduleTypeDef {
  id: ScheduleType;
  name: string;
  sleepinessPerHour: number;
  emotionBias: Record<string, number> | null;
}

/**
 * Sanitize sleepiness config: {drainPerReplyChar 0..1 default 0.01 (added per reply char, positive = sleepier),
 * idlePerHour 0..20 default 2 (added per hour with no activity / normal periods)}.
 */
export function sanitizeSleepinessCfg(raw: unknown): SleepinessCfg {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  return {
    drainPerReplyChar: num(r.drainPerReplyChar, 0.01, 0, 1),
    idlePerHour: num(r.idlePerHour, 2, 0, 20),
  };
}

/** Default hourly sleepiness rate (fallback when scheduleTypes is missing, aligned with DSH DEFAULTS.scheduleTypes). */
const DEFAULT_SLEEPINESS_PER_HOUR: Readonly<Record<ScheduleType, number>> = Object.freeze({
  sleep: -12,
  rest: -6,
  work: 6,
  sport: 8,
  social: 3,
  leisure: 2,
  normal: 0,
});

/** Minimal state shape consumable by advanceSleepiness. */
export interface SleepinessStateLike {
  sleepiness?: unknown;
  sleepinessAt?: unknown;
}

/**
 * Advance sleepiness (non-decreasing, only sleep/rest decrease it): over Δt=(now-sleepinessAt)/3600e3 hours,
 * current activity non-normal and present in scheduleTypes → v += sleepinessPerHour·Δt (unconfigured → 0);
 * no activity or normal → v += cfg.idlePerHour·Δt (slow rise); clamp 0..100, no convergence term.
 */
export function advanceSleepiness(
  state: SleepinessStateLike,
  cfg: unknown,
  scheduleItems: unknown,
  now: unknown,
  timezone: unknown,
  scheduleTypes?: ScheduleTypeDef[],
): { sleepiness: number; sleepinessAt: number } {
  const c = sanitizeSleepinessCfg(cfg);
  const st = (state && typeof state === 'object' && !Array.isArray(state)) ? state as Record<string, unknown> : {};
  const to = Number.isFinite(now as number) ? Number(now) : Date.now();
  const from = Number.isFinite(st.sleepinessAt as number) ? Number(st.sleepinessAt) : to;
  const nextAt = to > from ? to : from;
  let v = Number.isFinite(Number(st.sleepiness)) ? clamp(Number(st.sleepiness), 0, 100) : 0;
  if (to > from) {
    const dt = (to - from) / 3600e3;
    const ca = currentActivity(scheduleItems, to, timezone);
    if (ca.kind === 'item' && ca.item.type !== 'normal') {
      const def = Array.isArray(scheduleTypes)
        ? scheduleTypes.find((d) => d && typeof d === 'object' && d.id === ca.item.type)
        : undefined;
      if (def && Number.isFinite(def.sleepinessPerHour)) {
        v += clamp(def.sleepinessPerHour, -20, 20) * dt;
      } else if (!Array.isArray(scheduleTypes)) {
        const rate = DEFAULT_SLEEPINESS_PER_HOUR[ca.item.type];
        if (Number.isFinite(rate)) v += clamp(rate, -20, 20) * dt;
      }
      // Unconfigured type → rate 0, no change.
    } else {
      v += c.idlePerHour * dt;
    }
    v = clamp(v, 0, 100);
  }
  return { sleepiness: clamp(v, 0, 100), sleepinessAt: nextAt };
}

/** Reply drain: sleepiness += textLength·drainPerReplyChar (positive = sleepier), clamp 0..100, returns the new value (does not mutate the input). */
export function drainForReply(state: SleepinessStateLike, cfg: unknown, textLength: unknown): number {
  const c = sanitizeSleepinessCfg(cfg);
  const st = (state && typeof state === 'object' && !Array.isArray(state)) ? state as Record<string, unknown> : {};
  const len = Number.isFinite(textLength as number) ? Math.max(0, Number(textLength)) : 0;
  const v = Number.isFinite(Number(st.sleepiness)) ? clamp(Number(st.sleepiness), 0, 100) : 0;
  return clamp(v + len * c.drainPerReplyChar, 0, 100);
}

/**
 * Sleepiness label (buckets unchanged):
 * 0-19 refreshed / 20-39 awake / 40-59 a little sleepy / 60-79 sleepy / 80-100 exhausted.
 */
export function sleepinessLabel(v: unknown): string {
  const s = Number.isFinite(v as number) ? clamp(Number(v), 0, 100) : 0;
  if (s < 20) return '精神饱满';
  if (s < 40) return '清醒';
  if (s < 60) return '有点困';
  if (s < 80) return '困倦';
  return '困得不行';
}
