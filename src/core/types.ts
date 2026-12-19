/**
 * PsycheFlow core — state, config and event contracts.
 *
 * ZERO host imports. The core speaks only in terms of affect geometry, decay
 * rates, homeostatic pressure and typed events. The host adapter (written LAST)
 * translates OpenClaw concepts — schedules, cron, tool calls, output counts —
 * into this vocabulary; no such concept appears here.
 */
import type { EmotionId } from './geometry.js';

/** Per-emotion decay parameters. Rates are derived: λ = ln2 / halfLifeHours. */
export interface EmotionDynamics {
  /** Baseline intensity in (0,1); the resting level of this emotion. */
  baseline: number;
  /** Half-life in hours of the SLOW phase; fast phase = halfLife × fastRatio. */
  halfLifeHours: number;
}
export type DynamicsMap = Record<EmotionId, EmotionDynamics>;

/**
 * Big Five personality dimensions in [-1,1] (standardized z-score direction).
 * These REPLACE the four humours (sanguine/melancholic/choleric/phlegmatic),
 * which have no empirical standing. Extraversion↔positive baseline and
 * Neuroticism↔negative baseline/recovery follow Watson & Clark (1992) and
 * Hemenover (2003); other mappings are marked as weaker engineering assumptions
 * in config.ts.
 */
export interface BigFive {
  openness: number;
  conscientiousness: number;
  extraversion: number;
  agreeableness: number;
  neuroticism: number;
}

/** Global affect parameters. */
export interface AffectConfig {
  /** Off-diagonal scale of the Plutchik wheel coupling matrix, [0,1]. HEURISTIC. */
  coupling: number;
  /** Fraction of an impulse routed to the fast (onset) phase, [0,1]. */
  fastWeight: number;
  /** Fast half-life = halfLifeHours × fastRatio. Verduyn onset stage. */
  fastRatio: number;
  /** Slow half-life = halfLifeHours × slowRatio. Verduyn offset stage. */
  slowRatio: number;
  /** Logit shift for a fully-damped impulse. Engineering gain, not a fitted constant. */
  gain: number;
  /** tanh damping coefficient. Engineering shape parameter. */
  dampK: number;
  /** Jangraw 2023 linear mood slope, normalized scale units per hour (≥0). */
  driftPerHour: number;
  /**
   * Mood-congruent drive: Σ g(u)·valence(emotion). Positive emotions lift mood,
   * negative emotions lower it, and relieving a negative emotion lifts it.
   * Clamps drift into [−1,0] via the same rate. Engineering coefficient.
   */
  moodRecovery: number;
  /**
   * Separate read-out gain for mood drift's projection onto valence. Kept
   * DISTINCT from `gain` (which scales impulse logits) so changing reactivity
   * does not silently change mood-readout strength.
   */
  driftGain: number;
}

/**
 * Sleep (Borbély / Daan-Beersma-Borbély two-process) parameters.
 * Simplified engineering variant: Process S is the exponential homeostatic
 * accumulator and Process C is a subtractive alerting cosine. The classical
 * model drives sleep/wake transitions through moving thresholds H+ / H−; that
 * switching layer is supplied by host schedule events and is NOT claimed here.
 */
export interface SleepConfig {
  /** Homeostatic ceiling S∞ (awake asymptote), default 100 (classical model uses 1). */
  ceiling: number;
  /** Homeostatic floor S0 (asleep asymptote), default 0. */
  floor: number;
  /** Awake time constant τw in hours: dS/dt = (S∞−S)/τw. Daan 1984: χw = 18.2 h. */
  tauWake: number;
  /** Sleep time constant τs in hours: dS/dt = −(S−S0)/τs. Daan 1984: χs = 4.2 h. */
  tauSleep: number;
  /** Circadian alerting amplitude in pressure points (Process C). */
  circadianAmplitude: number;
  /** Local clock hour at which circadian ALERTING peaks; sleepiness peaks 12h later. */
  alertPeakHour: number;
  /** Fatigue dose per output unit (chars / items). Engineering rates. */
  fatigueRates: FatigueRates;
}

export interface FatigueRates {
  textPerChar: number;
  voicePerChar: number;
  stickerPerItem: number;
  mediaPerItem: number;
}

/**
 * Independent friction (irritation) scalar. This is an ENGINEERING construct
 * for output-cost pressure, NOT a construct in Plutchik/Russell affect theory.
 */
export interface FrictionConfig {
  /** Half-life in hours of friction decay. */
  halfLifeHours: number;
  /** Accrual dose per output unit; kept separate from sleep fatigue. */
  rates: FatigueRates;
  /** Saturation scale in points; larger = slower approach to 100. */
  saturationScale: number;
}

export interface OutputCounts {
  textLength: number;
  voiceChars: number;
  stickerCount: number;
  mediaCount: number;
}

/** Named Big-Five profiles are conveniences for simulation, not personality types. */
export type ProfileId = 'balanced' | 'resilient' | 'reactive' | 'steady' | 'sensitive';

/** A complete core configuration. Every field is a number or a plain record. */
export interface CoreConfig {
  /** The resolved Big Five vector actually in force (never a profile label). */
  personality: BigFive;
  dynamics: DynamicsMap;
  affect: AffectConfig;
  sleep: SleepConfig;
  friction: FrictionConfig;
}

/**
 * Persisted dynamic state. Two phases per emotion: total logit `l` and the slow
 * deviation `s`; the fast deviation is derived as l − β − s. Storing (l, s) keeps
 * the serializer compatible with earlier records while making the math primitive.
 */
export interface CoreState {
  /** Total logit per emotion in canonical order. */
  logits: Record<EmotionId, number>;
  /** Slow-phase logit deviation per emotion. */
  slow: Record<EmotionId, number>;
  /** Homeostatic sleep pressure (sleepiness ceiling/floor). */
  S: number;
  /** Independent friction scalar (0..100). */
  friction: number;
  /** Core-affect drift under quiet rest, in [−1,0]. Read-out projection only. */
  drift: number;
  /** Emotion clock (ms). */
  affectAt: number;
  /** Homeostatic clock (ms). */
  sleepAt: number;
  /** Friction clock (ms). */
  frictionAt: number;
  /** Drift clock (ms). */
  driftAt: number;
}

/** The ONLY input channel to the core. All host concepts map to one of these. */
export type CoreEvent =
  /**
   * Antecedent attenuation gate (Gross 1998/2002: cognitive reappraisal is
   * antecedent-focused — it changes the response BEFORE the emotion is
   * generated). Scales every affect impulse in THIS step by (1 − strength),
   * before damping. strength ∈ [0,1]; 0 = no change, 1 = full suppression.
   * It never writes state directly, so without a same-step affect pulse it
   * has no effect — a reappraisal with nothing to reappraise changes nothing.
   */
  | { kind: 'reappraisal'; strength: number }
  /** A damped emotional impulse on one emotion, magnitude in [-1,1]. */
  | { kind: 'affect'; emotion: EmotionId; magnitude: number }
  /** A set damped at once; the core damps each independently and couples them. */
  | { kind: 'affectSet'; deltas: Partial<Record<EmotionId, number>> }
  /** Absolute homeostatic target override (sleep / wake transition). */
  | { kind: 'sleepTarget'; mode: 'awake' | 'asleep' | 'hold' }
  /** A one-shot pressure dose (positive → toward ceiling), e.g. a cron sleepinessDelta. */
  | { kind: 'sleepDose'; points: number }
  /** A one-shot recovery dose toward the floor; the signed twin of sleepDose. */
  | { kind: 'sleepRelief'; points: number }
  /** A completed turn's output counts → fatigue + friction doses. */
  | { kind: 'outputs'; counts: OutputCounts }
  /** A one-shot friction dose (event-driven). */
  | { kind: 'frictionDose'; points: number }
  /** The local clock hour for the circadian term at this step. */
  | { kind: 'localHour'; hour: number };

/** Observable output of one step. */
export interface CoreOutput {
  state: CoreState;
  /** Independent intensity per emotion in (0,1). */
  intensities: Record<EmotionId, number>;
  /** Displayed sleepiness (homeostatic minus circadian alerting), 0..100. */
  sleepiness: number;
  /** Circumplex projection of the current affect state. */
  coreAffect: { valence: number; arousal: number };
  /** Number of affect impulses applied this step. */
  applied: number;
  /** Number of affect impulses dropped (past cap or invalid). */
  ignored: number;
}

/** Default cap on the number of affect deltas accepted in one step. */
export const DEFAULT_AFFECT_CAP = 3;
