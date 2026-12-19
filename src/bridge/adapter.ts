/**
 * PsycheFlow bridge — the four gates, as pure functions.
 *
 * GATE 1 (event normalization). Affect is momentary (EMA event-contingent,
 * Stone & Shiffman 1994). Retrospective reports keep ONLY peak + end; duration
 * is carried but never weighted — that encoding follows the peak-end rule
 * (Kahneman 2000). Injecting a remembered summary as a fresh impulse is a
 * separate ENGINEERING approximation, not a claim of that rule. No text->emotion
 * inference exists — that is why there is no such input type.
 *
 * GATE 2 (input de-duplication — NOT emotional habituation). Re-reporting the
 * same emotion in a short window discounts that item by rho^(n-1); a distinct
 * emotion in the same turn is exempt. This is I/O hygiene for a model that can
 * repeat itself, not an implementation of habituation: in the affect literature
 * repeated attention to a feeling can intensify it (rumination), so no direction
 * is claimed from habituation research. The 2 h window and rho are ENGINEERING
 * calibrations. Coefficients are ENGINEERING throughout.
 *
 * GATE 3 (time dual channel). Zeitgebers move circadian PHASE via a PRC whose
 * crossover is the ENDOGENOUS core-body-temperature nadir, which shifts with the
 * accumulated phase (Khalsa 2003) — a fixed wall-clock nadir would drag the
 * clock back after any shift. Separately they produce an immediate ALERTING
 * correction on the display only — masking, an exogenous effect superposed on
 * the output that does not move the clock (Aschoff 1960; Mrosovsky & Hattar
 * 2003). Neither writes the homeostatic accumulator S, preserving core
 * semigroup law.
 *
 * GATE 4 (relations). Partner-specific state is kept outside the core. Relation
 * events become ordinary affect pulses; functional support is a stress x support
 * INTERACTION (a keep-factor on this turn's negative pulses, Cohen & Wills 1985),
 * not a mood lift; structural support is a small trust main effect. Threat cues
 * are amplified by ECR anxiety. Avoidance is expression-only. See relation.ts for
 * the full evidence boundary: all sources study humans, none studies an AI.
 *
 * All coefficients are exported and labelled by evidence grade. No host imports.
 */
import {
  clamp, num, AFFECT_POSITIONS, EMOTION_IDS,
  type EmotionId, type CoreEvent,
} from '../core/index.js';
import {
  emptyBridgeRuntime,
} from './state-map.js';
import {
  gateRelations, applyNegativeBuffer,
  type RelationalOp, type RelationalExpression,
} from './relation.js';
import type {
  PsycheInput, AffectDeltaInput, AffectInput, RetrospectiveInput, ZeitgeberInput,
  SleepStateInput, DoseInput, OutputInput, RegulationInput, ZeitgeberType,
  RegulationStrategy, BridgeRuntimeState, HabituationRecord,
} from './types.js';

/* ---------------------------------------------------------- tunables (all ENGINEERING) */

/**
 * Input de-duplication gate (NOT emotional habituation): a chat model that
 * re-reports the same emotion within one reporting window is likely echoing
 * itself, so each repeat is discounted. This is an I/O hygiene rule, not a
 * claim about human habituation — repeating a felt emotion can instead intensify
 * it (rumination). 🟡 direction is an engineering choice, 🔴 value.
 */
export const REPEAT_DISCOUNT_RHO = 0.6;
/** Window within which repeats are discounted (ms). 🔴 engineering. */
export const REPEAT_WINDOW_MS = 2 * 60 * 60 * 1000;
/**
 * Down-weight for a remembered (retrospective) episode relative to a momentary
 * report. The peak-end RULE supports using only (peak+end)/2 as the summary; it
 * does NOT license injecting that summary as a fresh affect impulse — that is a
 * 🔴 engineering approximation. Kept < 1 as a conservative choice. 🔴 value.
 */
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
  light: 1, exercise: 0.6, meal: 0.3, social: 0.2,
});
/**
 * I/O report cap: the maximum number of discrete emotion labels a chat model may
 * put in one tool call. This is a bandwidth/convenience limit of the reporting
 * channel, NOT working-memory capacity and NOT a claim about how many emotions a
 * person can feel at once — that is why no Cowan/Miller anchor is claimed here.
 * The core keeps all eight independent intensities in parallel regardless. 🔴 value.
 */
export const ATTENTIONAL_FOCUS_CAPACITY = 3;

/* ---------------------------------------------------------- GATE 1: normalization */

/** Unit-safe magnitude of a Russell point on the [-1,1]^2 plane, in 0..1. */
export function affectMagnitude(valence: unknown, arousal: unknown): number {
  const v = clamp(valence, -1, 1);
  const a = clamp(arousal, -1, 1);
  return Math.min(1, Math.hypot(v, a) / Math.SQRT2);
}

/**
 * Project a Russell (valence, arousal) point onto the eight Plutchik positions.
 * Weight of emotion i is the positive cosine with its conventional (engineering)
 * circumplex anchor; weights are normalized and scaled by point magnitude, so a calm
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

/**
 * Remembered episode -> an affect delta set. The peak-end RULE (Kahneman 2000)
 * supports keeping only (peak+end)/2 and dropping duration. Treating that
 * remembered summary as an impulse injected into CURRENT affect is an additional
 * 🔴 engineering approximation: recalling and living an episode are different
 * events, so no literature claim is made for the injection itself.
 */
export function retrospectiveToDeltas(ev: RetrospectiveInput): Partial<Record<EmotionId, number>> {
  const peak = clamp(ev.peak, -1, 1);
  const end = clamp(ev.end, -1, 1);
  const remembered = (peak + end) / 2;
  const v = Math.abs(remembered) * Math.sign(clamp(ev.valence, -1, 1) || remembered) * RETROSPECTIVE_WEIGHT;
  return projectToDeltas(v, 0);
}

/* ---------------------------------------------------------- GATE 2: input de-duplication */

/** Discount factor for the n-th same-emotion report (n>=1). I/O hygiene, not habituation. */
export function repeatDiscountFactor(count: number): number {
  const n = Number.isFinite(count) ? Math.max(1, Math.floor(count)) : 1;
  return Math.pow(REPEAT_DISCOUNT_RHO, n - 1);
}


/* ---------------------------------------------------------- GATE 3: time dual channel */

/** Shortest signed hour difference from `h` to `ref`, in (-12, 12]. */
function signedHourDiff(h: number, ref: number): number {
  const d = ((h - ref) % 24 + 24) % 24;
  return d > 12 ? d - 24 : d;
}

/**
 * PRC phase delta (hours) for a zeitgeber at local hour `h`.
 *
 * A phase-response curve is defined relative to ENDOGENOUS phase, not wall-clock
 * time: Khalsa et al. (2003) anchor the crossover at the core-body-temperature
 * minimum. Once prior cues have shifted the clock by `phaseOffset`, that minimum
 * sits at CBT_NADIR_HOUR + phaseOffset. Using a fixed 05:00 after a shift would
 * create an artificial restoring force toward wall-clock 05:00 — the clock would
 * be pushed back to a phase it never had. So the reference moves with the clock.
 *
 * Before the (shifted) nadir -> delay (positive), after -> advance (negative).
 * Magnitude scales with cue weight and intensity. 🟢 sign/order, 🔴 amplitude.
 */
export function phaseDelta(
  type: ZeitgeberType, intensity: unknown, localHour: number, phaseOffset = 0,
): number {
  const weight = ZEITGEBER_WEIGHT[type] ?? 0;
  if (weight <= 0) return 0;
  const strength = clamp(intensity, 0, 1);
  const offset = Number.isFinite(phaseOffset) ? phaseOffset : 0;
  const diff = signedHourDiff(localHour, CBT_NADIR_HOUR + offset);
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

/** Clean discrete deltas: known emotions, finite, in [-1,1], top ATTENTIONAL_FOCUS_CAPACITY by |value|. */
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
  for (const e of entries.slice(0, ATTENTIONAL_FOCUS_CAPACITY)) out[e.id] = e.value;
  return out;
}

function asAffectDelta(v: PsycheInput): v is AffectDeltaInput { return v.kind === 'affectDelta'; }
function asAffect(v: PsycheInput): v is AffectInput { return v.kind === 'affect'; }
function asRetro(v: PsycheInput): v is RetrospectiveInput { return v.kind === 'retrospective'; }
function asZeit(v: PsycheInput): v is ZeitgeberInput { return v.kind === 'zeitgeber'; }
function asSleepState(v: PsycheInput): v is SleepStateInput { return v.kind === 'sleepState'; }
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
  /** Bridge runtime AFTER this turn (phase, de-dup records, relational states). */
  runtime: BridgeRuntimeState;
  /** Display-only alerting correction summed over this turn. */
  masking: number;
  /** Regulation strategy in force this turn, if any. */
  regulation: RegulationStrategy | null;
  /** Expression-layer relational read-out for the active partner, if any. */
  relation: RelationalExpression | null;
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

  // GATE 4: relational operations are translated BEFORE the affect pool is
  // formed, so relational impulses obey the same de-duplication and variety
  // rules as self-reports. Nothing here writes core state directly.
  const relOps: RelationalOp[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    if (raw.kind === 'relationDefine') {
      relOps.push({
        op: 'define', partnerId: raw.partnerId, label: raw.label, model: raw.model,
        anxiety: raw.anxiety, avoidance: raw.avoidance,
      });
    } else if (raw.kind === 'relationEvent') {
      relOps.push({
        op: 'event', partnerId: raw.partnerId, eventType: raw.type, intensity: raw.intensity,
      });
    } else if (raw.kind === 'relationSelect') {
      relOps.push({ op: 'select', partnerId: raw.partnerId });
    } else if (raw.kind === 'relationRemove') {
      relOps.push({ op: 'remove', partnerId: raw.partnerId });
    }
  }
  const rel = gateRelations(relOps, base.relations ?? {}, base.activePartnerId ?? null, now);

  // Collect every affect-bearing delta first so the de-duplication "variety"
  // test sees the whole turn, not one input at a time.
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
  if (Object.keys(rel.deltas).length > 0) pending.push({ deltas: rel.deltas, at: now });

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
      const within = !!prev && Number.isFinite(p.at - prev.at) && (p.at - prev.at) <= REPEAT_WINDOW_MS;
      const count = within ? Math.max(1, prev.count + 1) : 1;
      const h = varied ? 1 : repeatDiscountFactor(count);
      const delta = (p.deltas[id] ?? 0) * h;
      if (delta !== 0) out[id] = delta;
      records[id] = { at: p.at, count };
    }
    // Functional support buffers THIS TURN'S negative pulses across all sources.
    // With no negative pulse present the keep-factor is inert — that is the
    // stress x support interaction, not a missing main effect.
    const buffered = applyNegativeBuffer(out, rel.negativeKeep);
    if (Object.keys(buffered).length > 0) affectEvents.push({ kind: 'affectSet', deltas: buffered });
  }

  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    if (asZeit(raw)) {
      // Zeitgebers are entraining cues only; they move phase and mask, never
      // set the sleep mode. Sleep/wake state has its own input kind below.
      const type = raw.type;
      const intensity = raw.intensity;
      // Evaluate the PRC against the CURRENT endogenous phase, then advance it.
      phaseAcc = clamp(phaseAcc + phaseDelta(type, intensity, hour, phaseAcc), -MAX_PHASE_OFFSET_HOURS, MAX_PHASE_OFFSET_HOURS);
      masking += maskingOf(type, intensity);
    } else if (asSleepState(raw)) {
      // Behavioural sleep state selects the Process-S mode — not a phase cue.
      pulseEvents.push({ kind: 'sleepTarget', mode: raw.mode === 'asleep' ? 'asleep' : 'awake' });
    } else if (asDose(raw)) {
      const sleep = Number(raw.sleep);
      const friction = Number(raw.friction);
      if (Number.isFinite(sleep) && sleep > 0) pulseEvents.push({ kind: 'sleepDose', points: sleep });
      if (Number.isFinite(sleep) && sleep < 0) pulseEvents.push({ kind: 'sleepRelief', points: -sleep });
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
      if (raw.strategy === 'suppression') {
        // Response-focused: changes expression only, never a core event.
        regulation = 'suppression';
      } else {
        // Antecedent-focused: attenuates THIS turn's affect impulses before the
        // core encodes them. Stacks multiplicatively with other reappraisals.
        regulation = 'reappraisal';
        pulseEvents.push({
          kind: 'reappraisal',
          strength: clamp(num(raw.strength, 0.5, 0, 1), 0, 1),
        });
      }
    }
  }

  // MODE events (sleepTarget) must be evaluated before drift by the core; order
  // within the batch is irrelevant to the core, but keep modes first for clarity.
  const events: CoreEvent[] = [...pulseEvents, ...affectEvents];

  return {
    events,
    runtime: {
      version: 3,
      phaseOffset: phaseAcc,
      habituation: records,
      relations: rel.relations,
      activePartnerId: rel.activePartnerId,
      cueAt: { ...(base.cueAt ?? {}) },
    },
    masking: clamp(masking, -MASKING_MAX_POINTS, 0),
    regulation,
    relation: rel.expression,
  };
}
