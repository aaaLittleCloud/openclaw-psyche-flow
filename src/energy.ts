/**
 * openclaw-psyche-flow — sleepiness model.
 *
 * A single sleepiness variable (0 = fully awake, 100 = exhausted). Sleepiness moves from two sources:
 *  ① schedule target — while a schedule slot with a sleepinessTarget is active, sleepiness approaches
 *     that target exponentially (nonlinear, fast early / slow near target); outside a slot it holds.
 *  ② reply drain — replies add sleepiness per character (sleepinessCfg.drainPerReplyChar).
 * The model can never write sleepiness directly. Pure functions, never throw; values have 2 decimals.
 */
import { clamp, num } from './utils.js';
import { round2 } from './mood-math.js';

/** Sleepiness config: reply drain rate. */
export interface SleepinessCfg {
  drainPerReplyChar: number;
}

/**
 * Sanitize sleepiness config: drainPerReplyChar 0..1, default 0.01 (added per reply char).
 */
export function sanitizeSleepinessCfg(raw: unknown): SleepinessCfg {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  return { drainPerReplyChar: num(r.drainPerReplyChar, 0.01, 0, 1) };
}

/** Minimal state shape consumable by drainForReply. */
export interface SleepinessStateLike {
  sleepiness?: unknown;
}

/**
 * Exponential approach of sleepiness toward a schedule target over dt hours:
 *   v ← target + (v − target)·exp(−dt/τ)
 * τ clamped 0.1..720 (default 2). Never overshoots; rounded to 2 decimals.
 */
export function approachSleepiness(
  current: unknown,
  target: unknown,
  dtHours: unknown,
  tauHours = 2,
): number {
  const v = clamp(Number(current), 0, 100);
  const t = clamp(Number(target), 0, 100);
  const dt = Math.max(0, Number.isFinite(Number(dtHours)) ? Number(dtHours) : 0);
  const tau = clamp(Number.isFinite(Number(tauHours)) ? Number(tauHours) : 2, 0.1, 720);
  if (!Number.isFinite(v) || !Number.isFinite(t) || dt <= 0) return round2(v);
  return round2(clamp(t + (v - t) * Math.exp(-dt / tau), 0, 100));
}

/** Reply drain: sleepiness += textLength·drainPerReplyChar, clamp 0..100, rounded to 2 decimals. */
export function drainForReply(state: SleepinessStateLike, cfg: unknown, textLength: unknown): number {
  const c = sanitizeSleepinessCfg(cfg);
  const st = (state && typeof state === 'object' && !Array.isArray(state)) ? state as Record<string, unknown> : {};
  const len = Number.isFinite(textLength as number) ? Math.max(0, Number(textLength)) : 0;
  const v = Number.isFinite(Number(st.sleepiness)) ? clamp(Number(st.sleepiness), 0, 100) : 0;
  return round2(clamp(v + len * c.drainPerReplyChar, 0, 100));
}
