/**
 * PsycheFlow bridge — the three literature gates, as pure functions.
 *
 * GATE 1 (event normalization). Affect is momentary (EMA event-contingent,
 * Stone & Shiffman 1994). Retrospective reports keep ONLY peak + end; duration
 * is carried but never weighted (peak-end rule, Kahneman 2000). No text->emotion
 * inference exists — that is why there is no such input type.
 *
 * GATE 2 (habituation). Repeating the same emotion in a short window reduces
 * each response by rho^(n-1); a turn spanning >1 distinct emotion is exempt
 * (variety slows hedonic adaptation, Lucas 2003 / Sheldon 2013). Coefficients
 * are ENGINEERING calibrations — the literature gives direction, not numbers.
 *
 * GATE 3 (time dual channel). Zeitgebers move circadian PHASE via a PRC anchored
 * at the core-body-temperature nadir (Khalsa 2003) and separately produce an
 * immediate ALERTING (masking) correction on the display only (Duffy 1996).
 * Neither writes the homeostatic accumulator S, preserving core semigroup law.
 *
 * All coefficients are exported and labelled by evidence grade. No host imports.
 */
import {
  clamp, AFFECT_POSITIONS, EMOTION_IDS,
  type EmotionId, type CoreEvent,
} from '../core/index.js';
import {
  emptyBridgeRuntime,
} from './state-map.js';
import type {
  PsycheInput, AffectDeltaInput, AffectInput, RetrospectiveInput, ZeitgeberInput, DoseInput,
  OutputInput, RegulationInput, ZeitgeberType, RegulationStrategy,
  BridgeRuntimeState, HabituationRecord,
} from './types.js';

/* ---------------------------------------------------------- tunables (all ENGINEERING) */

/** Habituation decay per repeat of the same emotion. 🟡 direction empirical, 🔴 value. */
export const HABITUATION_RHO = 0.6;
/** Window within which repeats accumulate (ms). 🔴 engineering. */
export const HABITUATION_WINDOW_MS = 2 * 60 * 60 * 1000;
/** Retrospective peak-end down-weight. 🟡 retrospective < momentary, 🔴 value. */
export const RETROSPECTIVE_WEIGHT = 0.5;
/** Core-body-temperature nadir (local hour) — PRC crossover. 🟢 empirical (~04:00-05:00). */
export const CBT_NADIR_HOUR = 5;
/** Base phase amplitude in hours at full intensity for a light cue. 🔴 engineering. */
export const PRC_AMPLITUDE_HOURS = 0.5;
/** Max accumulated phase drift (hours) — bounds physiological plausibility. 🔴 engineering. */
export const MAX_PHASE_OFFSET_HOURS = 4;
/** Immediate alerting (masking) points at full light intensity; lowers displayed sleepiness. 🔴 engineering. */
export const MASKING_MAX_POINTS = 8;
/** Relative entrainment strength by cue type. 🟢 ordering (light >> social), 🔴 ratios. */
export const ZEITGEBER_WEIGHT: Readonly<Record<ZeitgeberType, number>> = Object.freeze({
  light: 1, exercise: 0.6, meal: 0.3, social: 0.2, sleep: 0, wake: 0,
});
/** Max affect keys accepted from one self-report / event projection. */
export const MAX_AFFECT_KEYS = 3;

/* ---------------------------------------------------------- GATE 1: normalization */

/** Unit-safe magnitude of a Russell point on the [-1,1]^2 plane, in 0..1. */
export function affectMagnitude(valence: unknown, arousal: unknown): number {
  const v = clamp(valence, -1, 1);
  const a = clamp(arousal, -1, 1);
  return Math.min(1, Math.hypot(v, a) / Math.SQRT2);
}

/**
 * Project a Russell (valence, arousal) point onto the eight Plutchik positions.
 * Weight of emotion i is the positive cosine with its measured circumplex
 * coordinate; weights are normalized and scaled by point magnitude, so a calm
 * center yields nothing and an extreme point yields a strong, focused delta.
 * When `labels` are supplied, projection is restricted to those emotions.
 */
export function projectToDeltas(
  valence: unknown,
  arousal: unknown,
  labels?: EmotionId[],
): Partial<Record<EmotionId, number>> {
  const v = clamp(valence, -1, 1);
  const a = clamp(arousal, -1, 1);
  const norm = Math.hypot(v, a);
  const mag = affectMagnitude(v, a);
  if (norm < 1e-6 || mag <= 0) return {};

  const allowed: readonly EmotionId[] = Array.isArray(labels) && labels.length > 0
    ? EMOTION_IDS.filter((id) => (labels as EmotionId[]).includes(id))
    : EMOTION_IDS;
  if (allowed.length === 0) return {};

  const weights: Array<{ id: EmotionId; w: number }> = [];
  let sum = 0;
  for (const id of allowed) {
    const pos = AFFECT_POSITIONS[id];
    const pNorm = Math.hypot(pos.valence, pos.arousal) || 1;
    const cos = (v * pos.valence + a * pos.arousal) / (norm * pNorm);
    const w = Math.max(0, cos);
    if (w > 0) { weights.push({ id, w }); sum += w; }
  }
  if (sum <= 0) {
    // Fallback: nearest single emotion by cosine, so an off-axis point still lands.
    let best: EmotionId = allowed[0];
    let bestCos = -Infinity;
    for (const id of allowed) {
      const pos = AFFECT_POSITIONS[id];
      const pNorm = Math.hypot(pos.valence, pos.arousal) || 1;
      const cos = (v * pos.valence + a * pos.arousal) / (norm * pNorm);
      if (cos > bestCos) { bestCos = cos; best = id; }
    }
    return { [best]: mag };
  }
  const out: Partial<Record<EmotionId, number>> = {};
  for (const { id, w } of weights) {
    const delta = (w / sum) * mag;
    if (delta > 0) out[id] = Math.min(1, delta);
  }
  return out;
}

/** Peak-end -> an affect delta set. Only (peak+end)/2 survives, down-weighted; duration dropped. */
export function retrospectiveToDeltas(ev: RetrospectiveInput): Partial<Record<EmotionId, number>> {
  const peak = clamp(ev.peak, -1, 1);
  const end = clamp(ev.end, -1, 1);
  const remembered = (peak + end) / 2;
  const v = Math.abs(remembered) * Math.sign(clamp(ev.valence, -1, 1) || remembered) * RETROSPECTIVE_WEIGHT;
  return projectToDeltas(v, 0);
}

/* ---------------------------------------------------------- GATE 2: habituation */

/** Response factor for the n-th repeat (n>=1) of one emotion. */
export function habituationFactor(count: number): number {
  const n = Number.isFinite(count) ? Math.max(1, Math.floor(count)) : 1;
  return Math.pow(HABITUATION_RHO, n - 1);
}

/**
 * Apply the habituation gate to a turn's affect deltas and advance the records.
 * A turn with more than one distinct emotion is exempt (variety breaks habituation).
 */
export function applyHabituation(
  deltas: Partial<Record<EmotionId, number>>,
  records: Record<string, HabituationRecord>,
  now: number,
): { deltas: Partial<Record<EmotionId, number>>; records: Record<string, HabituationRecord> } {
  const ids = Object.keys(deltas) as EmotionId[];
  if (ids.length === 0) return { deltas: {}, records };
  const varied = new Set(ids).size > 1;
  const next: Record<string, HabituationRecord> = { ...records };
  const out: Partial<Record<EmotionId, number>> = {};
  for (const id of ids) {
    const prev = records[id];
    const within = !!prev && Number.isFinite(now - prev.at) && (now - prev.at) <= HABITUATION_WINDOW_MS;
    const count = within ? Math.max(1, prev.count + 1) : 1;
    const h = varied ? 1 : habituationFactor(count);
    const value = deltas[id] ?? 0;
    const scaled = value * h;
    if (scaled !== 0) out[id] = scaled;
    next[id] = { at: now, count };
  }
  return { deltas: out, records: next };
}

/* ---------------------------------------------------------- GATE 3: time dual channel */

/** Shortest signed hour difference from `h` to `ref`, in (-12, 12]. */
function signedHourDiff(h: number, ref: number): number {
  const d = ((h - ref) % 24 + 24) % 24;
  return d > 12 ? d - 24 : d;
}

/**
 * PRC phase delta (hours) for a zeitgeber at local hour `h`.
 * Before the temperature nadir -> delay (positive), after -> advance (negative).
 * Magnitude scales with cue weight and intensity. 🟢 sign/order, 🔴 amplitude.
 */
export function phaseDelta(type: ZeitgeberType, intensity: unknown, localHour: number): number {
  const weight = ZEITGEBER_WEIGHT[type] ?? 0;
  if (weight <= 0) return 0;
  const strength = clamp(intensity, 0, 1);
  const diff = signedHourDiff(localHour, CBT_NADIR_HOUR);
  if (Math.abs(diff) < 1e-9) return 0;
  const direction = diff < 0 ? 1 : -1; // before nadir -> delay (+), after -> advance (-)
  return direction * PRC_AMPLITUDE_HOURS * weight * strength;
}

/** Immediate alerting (masking) correction on displayed sleepiness; negative = more alert. */
export function maskingOf(type: ZeitgeberType, intensity: unknown): number {
  if (type !== 'light' && type !== 'exercise' && type !== 'meal') return 0;
  const strength = clamp(intensity, 0, 1);
  const weight = ZEITGEBER_WEIGHT[type] ?? 0;
  return -MASKING_MAX_POINTS * weight * strength;
}

/* ---------------------------------------------------------- input guards */

/** Clean discrete deltas: known emotions, finite, in [-1,1], top MAX_AFFECT_KEYS by |value|. */
export function cleanDeltas(raw: unknown): Partial<Record<EmotionId, number>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries: Array<{ id: EmotionId; value: number }> = [];
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!(EMOTION_IDS as readonly string[]).includes(key)) continue;
    const n = Number(value);
    if (!Number.isFinite(n)) continue;
    const v = clamp(n, -1, 1);
    if (v !== 0) entries.push({ id: key as EmotionId, value: v });
  }
  entries.sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
  const out: Partial<Record<EmotionId, number>> = {};
  for (const e of entries.slice(0, MAX_AFFECT_KEYS)) out[e.id] = e.value;
  return out;
}

function asAffectDelta(v: PsycheInput): v is AffectDeltaInput { return v.kind === 'affectDelta'; }
function asAffect(v: PsycheInput): v is AffectInput { return v.kind === 'affect'; }
function asRetro(v: PsycheInput): v is RetrospectiveInput { return v.kind === 'retrospective'; }
function asZeit(v: PsycheInput): v is ZeitgeberInput { return v.kind === 'zeitgeber'; }
function asDose(v: PsycheInput): v is DoseInput { return v.kind === 'dose'; }
function asOutput(v: PsycheInput): v is OutputInput { return v.kind === 'output'; }
function asReg(v: PsycheInput): v is RegulationInput { return v.kind === 'regulation'; }

/* ---------------------------------------------------------- main adapter */

export interface AdaptContext {
  now: number;
  /** Local clock hour (0..24) at `now`, provided by the host (timezone knowledge stays outside). */
  localHour: number;
}

export interface AdaptResult {
  /** The single CoreEvent[] batch to hand to core.step(). */
  events: CoreEvent[];
  /** Bridge runtime AFTER this turn (habituation records + accumulated phase). */
  runtime: BridgeRuntimeState;
  /** Display-only alerting correction summed over this turn. */
  masking: number;
  /** Regulation strategy in force this turn, if any. */
  regulation: RegulationStrategy | null;
}

/**
 * Translate one turn's PsycheInput[] into one CoreEvent[] batch plus the host-side
 * side-effects the core does not own. Pure: never mutates inputs or stored runtime.
 */
export function adapt(
  inputs: PsycheInput[],
  runtime: BridgeRuntimeState,
  ctx: AdaptContext,
): AdaptResult {
  const list = Array.isArray(inputs) ? inputs : [];
  const now = Number.isFinite(ctx.now) ? ctx.now : Date.now();
  const hour = clamp(ctx.localHour, 0, 24);
  const base = runtime && typeof runtime === 'object' ? runtime : emptyBridgeRuntime();

  let phaseAcc = clamp(Number(base.phaseOffset), -MAX_PHASE_OFFSET_HOURS, MAX_PHASE_OFFSET_HOURS);
  if (!Number.isFinite(phaseAcc)) phaseAcc = 0;
  let masking = 0;
  let regulation: RegulationStrategy | null = null;
  let records: Record<string, HabituationRecord> = { ...base.habituation };
  const affectEvents: CoreEvent[] = [];
  const pulseEvents: CoreEvent[] = [];

  // Collect every affect-bearing delta first so habituation's "variety" test
  // sees the whole turn, not one input at a time.
  type Pending = { deltas: Partial<Record<EmotionId, number>>; at: number };
  const pending: Pending[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    if (asAffectDelta(raw)) {
      pending.push({ deltas: cleanDeltas(raw.deltas), at: Number(raw.at) || now });
    } else if (asAffect(raw)) {
      pending.push({ deltas: projectToDeltas(raw.valence, raw.arousal, raw.labels), at: Number(raw.at) || now });
    } else if (asRetro(raw)) {
      pending.push({ deltas: retrospectiveToDeltas(raw), at: Number(raw.at) || now });
    }
  }

  // A turn is "varied" if the union of all its affect deltas spans >1 emotion.
  const allIds = new Set<EmotionId>();
  for (const p of pending) for (const id of Object.keys(p.deltas) as EmotionId[]) allIds.add(id);
  const varied = allIds.size > 1;

  for (const p of pending) {
    const ids = Object.keys(p.deltas) as EmotionId[];
    if (ids.length === 0) continue;
    const out: Partial<Record<EmotionId, number>> = {};
    for (const id of ids) {
      const prev = records[id];
      const within = !!prev && Number.isFinite(p.at - prev.at) && (p.at - prev.at) <= HABITUATION_WINDOW_MS;
      const count = within ? Math.max(1, prev.count + 1) : 1;
      const h = varied ? 1 : habituationFactor(count);
      const delta = (p.deltas[id] ?? 0) * h;
      if (delta !== 0) out[id] = delta;
      records[id] = { at: p.at, count };
    }
    if (Object.keys(out).length > 0) affectEvents.push({ kind: 'affectSet', deltas: out });
  }

  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    if (asZeit(raw)) {
      const type = raw.type;
      const intensity = raw.intensity;
      if (type === 'sleep' || type === 'wake') {
        pulseEvents.push({ kind: 'sleepTarget', mode: type === 'sleep' ? 'asleep' : 'awake' });
      } else {
        phaseAcc = clamp(phaseAcc + phaseDelta(type, intensity, hour), -MAX_PHASE_OFFSET_HOURS, MAX_PHASE_OFFSET_HOURS);
        masking += maskingOf(type, intensity);
      }
    } else if (asDose(raw)) {
      const sleep = Number(raw.sleep);
      const friction = Number(raw.friction);
      if (Number.isFinite(sleep) && sleep > 0) pulseEvents.push({ kind: 'sleepDose', points: sleep });
      if (Number.isFinite(friction) && friction > 0) pulseEvents.push({ kind: 'frictionDose', points: friction });
    } else if (asOutput(raw)) {
      pulseEvents.push({
        kind: 'outputs',
        counts: {
          textLength: Math.max(0, Number(raw.text) || 0),
          voiceChars: Math.max(0, Number(raw.voice) || 0),
          stickerCount: Math.max(0, Number(raw.sticker) || 0),
          mediaCount: Math.max(0, Number(raw.media) || 0),
        },
      });
    } else if (asReg(raw)) {
      regulation = raw.strategy === 'suppression' ? 'suppression' : 'reappraisal';
    }
  }

  // MODE events (sleepTarget) must be evaluated before drift by the core; order
  // within the batch is irrelevant to the core, but keep modes first for clarity.
  const events: CoreEvent[] = [...pulseEvents, ...affectEvents];

  return {
    events,
    runtime: { version: 1, phaseOffset: phaseAcc, habituation: records },
    masking: clamp(masking, -MASKING_MAX_POINTS, 0),
    regulation,
  };
}
