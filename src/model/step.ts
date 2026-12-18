/**
 * PsycheFlow 1.0 — the single state-transition operator.
 *
 * Every state change goes through `step()`: time drift, mood deltas, output fatigue, and event effects.
 * One pure function owns the ordering, so double advancement is structurally impossible.
 *
 * Order: (1) time drift of emotions, homeostatic S, irritation; (2) event one-shot deltas; (3) reported mood
 * deltas; (4) output fatigue + irritation accrual; (5) derive displayed sleepiness from S + circadian C;
 * (6) advance clocks. Inputs are optional and additive, so a read-only prompt step and a write step share
 * the same operator. Never mutates the input; never throws.
 */
import { clamp } from '../utils.js';
import {
  type EmotionVector, sanitizeLogits, decayLogits, applyMoodDeltas,
} from './emotions.js';
import {
  type SleepinessCfg, type OutputCounts, ZERO_COUNTS,
  advanceHomeostatic, addFatigue, displaySleepiness,
} from './sleepiness.js';
import {
  type IrritationCfg, decayIrritation, addIrritation,
} from './irritation.js';

/** The persisted dynamic state that step() evolves. */
export interface CoreState {
  /** Emotion logits in Plutchik order. */
  logits: EmotionVector;
  /** Homeostatic sleep pressure S (0..100). */
  S: number;
  /** Irritation scalar (0..100). */
  irritation: number;
  /** Emotion decay clock (ms). */
  updatedAt: number;
  /** Homeostatic pressure clock (ms). */
  sleepinessAt: number;
  /** Irritation decay clock (ms). */
  irritationAt: number;
}

/** Config inputs to step(). */
export interface StepConfig {
  dynamics: unknown;
  sleepinessCfg: SleepinessCfg;
  irritationCfg: IrritationCfg;
  /** Effective rate per hour from the active schedule slot; null = no slot. */
  slotRate: number | null;
  /** Local clock hour (float) for the circadian term. */
  localHour: number;
}

/** Optional inputs collected this step. */
export interface StepInputs {
  /** One-shot mood deltas from psyche_feel or a fired event. */
  mood?: unknown;
  /** Per-medium output counts from a completed turn. */
  outputs?: OutputCounts;
  /** Irritation one-shot adjustment (e.g. event), already in points. */
  irritationDelta?: number;
  /** Homeostatic S one-shot adjustment (e.g. event sleepinessDelta). */
  sleepinessDelta?: number;
  /** Absolute targets applied after time drift, used by direct config writes. */
  setS?: number;
  setIrritation?: number;
}

export interface StepResult {
  state: CoreState;
  /** Mood deltas actually applied. */
  applied: number;
  /** Mood deltas ignored (past cap or unknown). */
  ignored: number;
  /** Displayed sleepiness after this step (S + C). */
  sleepiness: number;
}

/** Sanitize a persisted core state into a complete, finite shape. */
export function sanitizeCore(raw: unknown, fallbackLogits?: unknown): CoreState {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  const numOr = (v: unknown, d: number): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
  };
  const now = Date.now();
  // Prefer stored logits; fall back to the caller's initial vector only when the field is absent.
  const logits = r.logits !== undefined ? sanitizeLogits(r.logits) : sanitizeLogits(fallbackLogits);
  return {
    logits,
    S: clamp(numOr(r.S, 0), 0, 100),
    irritation: clamp(numOr(r.irritation, 0), 0, 100),
    updatedAt: numOr(r.updatedAt, now),
    sleepinessAt: numOr(r.sleepinessAt, now),
    irritationAt: numOr(r.irritationAt, now),
  };
}

/** Fresh core state with neutral emotions and zero pressure. */
export function initialCore(logits?: unknown, initialSleepiness = 0): CoreState {
  const now = Date.now();
  return {
    logits: sanitizeLogits(logits),
    S: clamp(Number(initialSleepiness), 0, 100),
    irritation: 0,
    updatedAt: now,
    sleepinessAt: now,
    irritationAt: now,
  };
}

/** Monotonic timestamp: never move a clock backwards on a system-clock rollback. */
const later = (now: number, previous: number): number => (now > previous ? now : previous);

/**
 * The single transition. `now` is the event timestamp; dt is computed per clock from its own anchor, so a
 * state hydrated after a long gap still drifts correctly and a repeated call with the same `now` is a no-op.
 */
export function step(state: CoreState, now: number, cfg: StepConfig, inputs: StepInputs = {}): StepResult {
  const t = Number.isFinite(now) ? now : Date.now();
  const s = sanitizeCore(state);
  const sleepCfg = cfg.sleepinessCfg;
  const irrCfg = cfg.irritationCfg;

  // 1. Time drift — each subsystem from its own clock.
  const emDt = Math.max(0, (t - s.updatedAt) / 3600e3);
  const slDt = Math.max(0, (t - s.sleepinessAt) / 3600e3);
  const irDt = Math.max(0, (t - s.irritationAt) / 3600e3);
  let logits = decayLogits(s.logits, cfg.dynamics, emDt);
  let S = advanceHomeostatic(s.S, cfg.slotRate ?? sleepCfg.baselinePressureRate, slDt);
  let irritation = decayIrritation(s.irritation, irrCfg, irDt);

  // 2. Event one-shot deltas (sleepinessDelta targets S, not the displayed value).
  if (Number.isFinite(inputs.sleepinessDelta) && Number(inputs.sleepinessDelta) !== 0) {
    S = clamp(S + Number(inputs.sleepinessDelta), 0, 100);
  }
  if (Number.isFinite(inputs.irritationDelta) && Number(inputs.irritationDelta) !== 0) {
    irritation = clamp(irritation + Number(inputs.irritationDelta), 0, 100);
  }
  if (Number.isFinite(inputs.setS)) S = clamp(Number(inputs.setS), 0, 100);
  if (Number.isFinite(inputs.setIrritation)) irritation = clamp(Number(inputs.setIrritation), 0, 100);

  // 3. Reported mood deltas (opposite pairing is built into applyMoodDeltas).
  const mood = applyMoodDeltas(logits, inputs.mood, 3);
  logits = mood.logits;

  // 4. Output fatigue + irritation accrual.
  const outputs = inputs.outputs ?? ZERO_COUNTS;
  S = addFatigue(S, outputs, sleepCfg);
  irritation = addIrritation(irritation, outputs, irrCfg);

  // 5. Displayed sleepiness = homeostatic + circadian.
  const sleepiness = displaySleepiness(S, cfg.localHour, sleepCfg);

  // 6. Clocks advance monotonically even when a subsystem had nothing to do.
  return {
    state: {
      logits,
      S,
      irritation,
      updatedAt: later(t, s.updatedAt),
      sleepinessAt: later(t, s.sleepinessAt),
      irritationAt: later(t, s.irritationAt),
    },
    applied: mood.applied,
    ignored: mood.ignored,
    sleepiness,
  };
}
