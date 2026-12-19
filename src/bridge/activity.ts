/**
 * Bridge — map an OBSERVABLE activity to the core's lawful channels.
 *
 * The old design asked the model to invent a signed "sleepiness per hour". That
 * is a physiological parameter the model cannot observe, and feeding it as an
 * extra dose double-drove Process S on top of the core's own tau-wake drift
 * (Daan, Beersma & Borbély 1984; Borbély 2022). In the two-process model, an
 * awake S rises toward its upper asymptote at rate 1/tauWake for the WHOLE wake
 * episode; local use-dependence (Tononi & Cirelli 2003; Vyazovskiy 2011) is a
 * mechanism of that rise, not a second additive input.
 *
 * So the input is now WHAT the agent is doing — a behaviour anyone can see —
 * and this module translates it into three channels the core already owns:
 *   - `sleep` selects the asleep Process-S mode (tauSleep recovery).
 *   - an awake activity MODULATES tauWake on a config copy: heavier use shortens
 *     it (faster rise), passive rest lengthens it. S still only ever approaches
 *     the ceiling — it never falls while awake. No second dose, no double count.
 *   - light / exercise / meal / social are genuine entraining cues; they become
 *     zeitgeber inputs at cue onset, feeding the existing PRC + masking gate.
 *
 * Structural direction follows the cited sources; every coefficient below is
 * an ENGINEERING calibration (🟡 ordering, 🔴 magnitude), not a human constant.
 */
import type { ZeitgeberType } from './types.js';

/** Behaviourally observable activity kinds — no invented physiological scale. */
export const ACTIVITY_KINDS = Object.freeze([
  'sleep', 'rest', 'work', 'exercise', 'meal', 'social', 'light', 'screen',
] as const);

export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

/** How one activity kind maps into lawful core channels at full intensity. */
export interface ActivityPlan {
  /** Sleep-wake behavioural state; null = leave the core's default awake law. */
  sleepMode: 'asleep' | null;
  /** Multiplier on tauWake while awake: <1 = faster S rise, >1 = slower. */
  tauWakeFactor: number;
  /** Entraining cue carried by this activity, if any. */
  zeitgeber: ZeitgeberType | null;
}

/**
 * Peak tauWake deviation at intensity 1. 🔴 engineering: bounds the modulation
 * so a busy slot cannot compress the homeostatic time constant arbitrarily.
 */
export const ACTIVITY_TAU_BOUND = 0.6;

const PLAN: Readonly<Record<ActivityKind, ActivityPlan>> = Object.freeze({
  sleep:    { sleepMode: 'asleep', tauWakeFactor: 1,    zeitgeber: null },
  rest:     { sleepMode: null,     tauWakeFactor: 1.5,  zeitgeber: null },
  work:     { sleepMode: null,     tauWakeFactor: 0.85, zeitgeber: null },
  exercise: { sleepMode: null,     tauWakeFactor: 0.7,  zeitgeber: 'exercise' },
  meal:     { sleepMode: null,     tauWakeFactor: 1,    zeitgeber: 'meal' },
  social:   { sleepMode: null,     tauWakeFactor: 0.95, zeitgeber: 'social' },
  light:    { sleepMode: null,     tauWakeFactor: 1,    zeitgeber: 'light' },
  screen:   { sleepMode: null,     tauWakeFactor: 0.9,  zeitgeber: null },
});

/** True for a declared activity kind; no silent fallback for unknown values. */
export function isActivityKind(v: unknown): v is ActivityKind {
  return typeof v === 'string' && (ACTIVITY_KINDS as readonly string[]).includes(v);
}

/**
 * Normalize a persisted kind. Legacy entries have no `kind`: `sleep` in the
 * title or a strongly negative legacy rate maps to `sleep`, a strongly positive
 * rate to `work`, everything else to light `rest`. Keeps old schedules useful.
 */
export function legacyKindFor(title: unknown, legacyRate: unknown): ActivityKind {
  const t = typeof title === 'string' ? title.toLowerCase() : '';
  const r = Number(legacyRate);
  // The Chinese character is intentional: legacy schedules used Chinese sleep titles.
  if (t.includes('sleep') || t.includes('睡') || (Number.isFinite(r) && r <= -0.3)) return 'sleep';
  if (Number.isFinite(r) && r >= 0.3) return 'work';
  return 'rest';
}

/**
 * Resolve one activity into its plan. Unknown kinds degrade to neutral `rest`.
 * Intensity scales only the DEVIATION from neutral, so intensity 0 = baseline
 * tauWake and no phase effect.
 */
export function activityPlan(kind: unknown, intensity: unknown): ActivityPlan {
  const base = isActivityKind(kind) ? PLAN[kind] : PLAN.rest;
  const s = Number(intensity);
  const strength = Number.isFinite(s) ? Math.max(0, Math.min(1, s)) : 1;
  if (base.sleepMode !== null) return { sleepMode: 'asleep', tauWakeFactor: 1, zeitgeber: null };
  const deviation = Math.max(-ACTIVITY_TAU_BOUND, Math.min(ACTIVITY_TAU_BOUND, base.tauWakeFactor - 1));
  return {
    sleepMode: null,
    tauWakeFactor: Math.max(0.25, 1 + deviation * strength),
    zeitgeber: base.zeitgeber,
  };
}

/**
 * Whether a schedule slot has just begun at local hour `h`. An entraining cue
 * acts at its ONSET, not on every turn it is merely active — repeated PRC
 * application would otherwise drive phase to its cap in a handful of turns.
 * `start` is HH:mm; `h` is a fractional local hour. 🔴 45-minute onset window.
 */
export const CUE_ONSET_WINDOW_HOURS = 0.75;

export function isCueOnset(start: unknown, localHour: unknown): boolean {
  if (typeof start !== 'string') return false;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(start);
  const h = Number(localHour);
  if (!m || !Number.isFinite(h)) return false;
  const startHour = Number(m[1]) + Number(m[2]) / 60;
  const diff = ((h - startHour) % 24 + 24) % 24;
  return diff < CUE_ONSET_WINDOW_HOURS;
}
