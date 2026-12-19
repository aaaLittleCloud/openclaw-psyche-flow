/**
 * PsycheFlow core — the single state-transition operator.
 *
 * This is the ONLY place state changes. Pure: (state, now, cfg, events) → output;
 * never mutates inputs, never throws. All host concepts are translated into
 * CoreEvent[] by the adapter written LAST; nothing here knows about OpenClaw.
 *
 * Three event classes, by scientific role:
 *   MODE   — parameters of the interval being advanced (sleepTarget, localHour).
 *            Applied BEFORE drift so the whole interval uses the right law.
 *   GATE   — antecedent reappraisal: attenuates THIS step's affect impulses
 *            before they are encoded (Gross 1998/2002). No state write of its own.
 *   PULSE  — instantaneous impulses at `now` (affect, sleepDose, sleepRelief,
 *            frictionDose, outputs). Applied AFTER drift. All affect pulses
 *            share ONE global cap.
 *
 * Transition order:
 *   1. DRIFT  — semigroup-exact relax of fast/slow emotion phases toward a STATIC
 *               baseline, Process S toward S∞/S0, friction toward 0; mood drift
 *               follows the LINEAR decline reported by Jangraw 2023, bounded at −1.
 *   2. PULSES — the GATE scales raw impulses (reappraisal), then each pulse is
 *               damped independently (tanh) and wheel-coupled; homeostatic/
 *               friction doses add through saturating maps.
 *   3. OBSERVE— intensities = sigmoid(logit + drift·valence projection);
 *               coreAffect = intensity-weighted circumplex centroid, mean-centered;
 *               sleepiness = clamp(S − circadian alerting). Arousal uses each
 *               emotion's conventional circumplex anchor directly — no second
 *               V-shape term (that would double-count the anchor's arousal).
 *   4. CLOCKS — advance monotonically.
 *
 * The mood-drift state is deliberately kept OUT of the internal logits: it is a
 * projection on the read-out only, so the emotion subsystem stays a time-invariant
 * linear system and keeps the exact semigroup property (invariant #3).
 */
import { clamp, num, asRecord, relax, linearDrift, saturate, damped, circadian, logit, sigmoid } from './math.js';
import {
  EMOTION_IDS, AFFECT_POSITIONS, couplingMatrix, emotionIndex,
  type EmotionId,
} from './geometry.js';
import {
  DEFAULT_AFFECT_CAP,
  type CoreConfig, type CoreEvent, type CoreOutput, type CoreState,
} from './types.js';

/** Fresh state: every emotion at baseline, zero pressure, zero drift. */
export function initialState(cfg: CoreConfig, now = Date.now()): CoreState {
  const logits = {} as Record<EmotionId, number>;
  const slow = {} as Record<EmotionId, number>;
  for (const id of EMOTION_IDS) {
    logits[id] = logit(cfg.dynamics[id].baseline);
    slow[id] = 0;
  }
  const t = Number.isFinite(now) ? now : Date.now();
  return { logits, slow, S: cfg.sleep.floor, friction: 0, drift: 0, affectAt: t, sleepAt: t, frictionAt: t, driftAt: t };
}

/** Sanitize stored state into a complete finite shape; migrates legacy field names. */
export function sanitizeState(raw: unknown, cfg: CoreConfig, now = Date.now()): CoreState {
  const r = asRecord(raw);
  const t = Number.isFinite(now) ? now : Date.now();
  const lg = asRecord(r.logits);
  const sl = asRecord(r.slow);
  const logits = {} as Record<EmotionId, number>;
  const slow = {} as Record<EmotionId, number>;
  for (const id of EMOTION_IDS) {
    logits[id] = num(lg[id], logit(cfg.dynamics[id].baseline), -30, 30);
    slow[id] = num(sl[id], 0, -30, 30);
  }
  return {
    logits, slow,
    S: clamp(num(r.S, cfg.sleep.floor, -1e6, 1e6), cfg.sleep.floor, cfg.sleep.ceiling),
    friction: clamp(num(r.friction, 0, -1e6, 1e6), 0, 100),
    drift: clamp(num(r.drift, 0, -1e6, 1e6), -1, 0),
    affectAt: num(r.affectAt, t, 0, 1e15),
    sleepAt: num(r.sleepAt ?? r.sleepinessAt, t, 0, 1e15),
    frictionAt: num(r.frictionAt ?? r.irritationAt, t, 0, 1e15),
    driftAt: num(r.driftAt, t, 0, 1e15),
  };
}

const later = (t: number, prev: number): number => (t > prev ? t : prev);
const hours = (t: number, anchor: number): number => Math.max(0, (t - anchor) / 3_600_000);

type SleepMode = 'awake' | 'asleep' | 'hold';

interface Work extends CoreState {
  localHour: number;
  applied: number;
  ignored: number;
  /** Σ g(u)·valence(emotion) of accepted pulses — signed mood-congruent drive. */
  drive: number;
}

interface Pulse {
  id: EmotionId;
  /** Canonical index of `id`, cached to avoid repeated linear lookups. */
  index: number;
  g: number;
}

/**
 * Antecedent reappraisal factor for this step (Gross 1998/2002). Several
 * reappraisal events in one batch compose as independent survival factors:
 * (1−s1)(1−s2)…, so two half-strength reappraisals leave a quarter, not zero.
 * No event → 1, i.e. the existing dynamics are byte-identical.
 */
function reappraisalFactor(events: CoreEvent[]): number {
  let keep = 1;
  for (const ev of events) {
    if (ev && ev.kind === 'reappraisal') {
      keep *= 1 - clamp(num(ev.strength, 0, 0, 1), 0, 1);
    }
  }
  return clamp(keep, 0, 1);
}

/**
 * Flatten every affect-bearing event into INDEPENDENT damped pulses. Damping each
 * stimulus before summation is what makes pulses superposable: two half-strength
 * inputs must not fuse into one full-strength input (that would break even a
 * monotonic dose–response). The caller applies the global cap afterwards.
 * `factor` is the antecedent reappraisal gate applied to raw magnitudes BEFORE
 * damping, matching Gross's antecedent-focused definition.
 */
function collectPulses(events: CoreEvent[], dampK: number, factor: number): Pulse[] {
  const pulses: Pulse[] = [];
  const push = (index: number, magnitude: unknown): void => {
    const g = damped(num(magnitude, 0, -1, 1) * factor, dampK);
    if (g !== 0) pulses.push({ id: EMOTION_IDS[index], index, g });
  };
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.kind === 'affect') {
      const idx = emotionIndex(ev.emotion);
      if (idx >= 0) push(idx, ev.magnitude);
    } else if (ev.kind === 'affectSet' && ev.deltas) {
      const src = asRecord(ev.deltas);
      for (let i = 0; i < EMOTION_IDS.length; i += 1) {
        const id = EMOTION_IDS[i];
        if (src[id] !== undefined) push(i, src[id]);
      }
    }
  }
  return pulses;
}

/** Apply damped pulses with wheel coupling and ONE global cap (strongest first). */
function applyAffect(w: Work, pulses: Pulse[], cfg: CoreConfig): Work {
  const ordered = [...pulses].sort((a, b) =>
    Math.abs(b.g) - Math.abs(a.g) || a.index - b.index);
  const accepted = ordered.slice(0, DEFAULT_AFFECT_CAP);
  const ignored = ordered.length - accepted.length;
  if (accepted.length === 0) return { ...w, ignored: w.ignored + ignored };

  const W = couplingMatrix(cfg.affect.coupling);
  const logits = { ...w.logits };
  const slow = { ...w.slow };
  let drive = 0;
  for (const pulse of accepted) {
    // Mood-congruence: the SIGN of the drive follows the emotion's valence.
    // joy+, trust+ lift mood; sadness+, fear+ depress it; relieving a negative
    // emotion (sadness with negative magnitude) lifts it. |g| alone cannot
    // distinguish these, and using it was a conceptual error.
    drive += pulse.g * AFFECT_POSITIONS[pulse.id].valence;
    const shift = cfg.affect.gain * pulse.g;
    const si = pulse.index;
    for (let j = 0; j < EMOTION_IDS.length; j += 1) {
      const target = EMOTION_IDS[j];
      const delta = shift * W[si][j];
      logits[target] = clamp(logits[target] + delta, -30, 30);
      slow[target] = clamp(slow[target] + (1 - cfg.affect.fastWeight) * delta, -30, 30);
    }
  }
  return {
    ...w, logits, slow, drive: w.drive + drive,
    applied: w.applied + accepted.length, ignored: w.ignored + ignored,
  };
}

/** Saturating homeostatic dose (Process S pressure); scale = ceiling − floor. */
function addSleep(S: number, dose: number, cfg: CoreConfig): number {
  return clamp(saturate(S, dose, cfg.sleep.ceiling, cfg.sleep.ceiling - cfg.sleep.floor), cfg.sleep.floor, cfg.sleep.ceiling);
}

/** Symmetric saturating relief toward the floor (recovery from a negative delta). */
function relieveSleep(S: number, dose: number, cfg: CoreConfig): number {
  const span = cfg.sleep.ceiling - cfg.sleep.floor;
  const x = cfg.sleep.floor + (S - cfg.sleep.floor) * Math.exp(-Math.max(0, dose) / span);
  return clamp(x, cfg.sleep.floor, cfg.sleep.ceiling);
}

/** Saturating friction dose into [0,100]. */
function addFriction(value: number, dose: number, cfg: CoreConfig): number {
  return clamp(saturate(value, dose, 100, cfg.friction.saturationScale), 0, 100);
}

/** Output counts → homeostatic and friction doses (four non-negative channels). */
function outputDoses(counts: unknown, cfg: CoreConfig): { sleep: number; friction: number } {
  const c = asRecord(counts);
  const f = cfg.sleep.fatigueRates;
  const r = cfg.friction.rates;
  const txt = Math.max(0, num(c.textLength, 0, 0, 1e9));
  const voice = Math.max(0, num(c.voiceChars, 0, 0, 1e9));
  const sticker = Math.max(0, num(c.stickerCount, 0, 0, 1e9));
  const media = Math.max(0, num(c.mediaCount, 0, 0, 1e9));
  return {
    sleep: txt * f.textPerChar + voice * f.voicePerChar + sticker * f.stickerPerItem + media * f.mediaPerItem,
    friction: txt * r.textPerChar + voice * r.voicePerChar + sticker * r.stickerPerItem + media * r.mediaPerItem,
  };
}

/** Apply a non-affect pulse. MODE events are handled before drift and never reach here. */
function applyPulse(w: Work, ev: CoreEvent, cfg: CoreConfig): Work {
  if (!ev || typeof ev !== 'object') return w;
  switch (ev.kind) {
    case 'sleepDose':
      return { ...w, S: addSleep(w.S, Math.max(0, num(ev.points, 0, -1e6, 1e6)), cfg) };
    case 'sleepRelief':
      return { ...w, S: relieveSleep(w.S, num(ev.points, 0, -1e6, 1e6), cfg) };
    case 'frictionDose':
      return { ...w, friction: addFriction(w.friction, Math.max(0, num(ev.points, 0, -1e6, 1e6)), cfg) };
    case 'outputs': {
      const { sleep, friction } = outputDoses(ev.counts, cfg);
      return {
        ...w,
        S: sleep > 0 ? addSleep(w.S, sleep, cfg) : w.S,
        friction: friction > 0 ? addFriction(w.friction, friction, cfg) : w.friction,
      };
    }
    default:
      return w;
  }
}

/**
 * Circumplex origin: the unweighted mean of the conventional affect anchors.
 * Subtracting it makes "all emotions equally active" map to (0, 0), so the
 * reported core-affect is a centered centroid with no ad-hoc offsets.
 */
const CIRCUMPLEX_ORIGIN: Readonly<{ valence: number; arousal: number }> = (() => {
  let v = 0;
  let ar = 0;
  for (const id of EMOTION_IDS) {
    v += AFFECT_POSITIONS[id].valence;
    ar += AFFECT_POSITIONS[id].arousal;
  }
  return Object.freeze({ valence: v / EMOTION_IDS.length, arousal: ar / EMOTION_IDS.length });
})();

/**
 * The single transition. `now` must be monotonic; clocks never move backwards.
 */
export function step(state: CoreState, now: number, cfg: CoreConfig, events: CoreEvent[] = []): CoreOutput {
  const t = Number.isFinite(now) ? now : Date.now();
  const s = sanitizeState(state, cfg, t);
  const list = Array.isArray(events) ? events : [];

  // MODE: determine interval parameters before advancing.
  let mode: SleepMode = 'awake';
  let localHour = 12;
  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.kind === 'sleepTarget') {
      mode = ev.mode === 'asleep' || ev.mode === 'hold' ? ev.mode : 'awake';
    } else if (ev.kind === 'localHour') {
      localHour = num(ev.hour, 12, 0, 23.999);
    }
  }
  let w: Work = { ...s, localHour, applied: 0, ignored: 0, drive: 0 };

  // 1. DRIFT — semigroup-exact relaxation from each subsystem's own clock.
  const a = cfg.affect;
  // fastRatio/slowRatio are direct multipliers of the emotion's base half-life:
  // fast < 1 < slow. fastRatio=0.18 yields a SHORT onset phase; slowRatio=3.5 a
  // LONG accumulation phase (Verduyn 2009 onset/offset). Never invert fastRatio —
  // that would make the "fast" phase slower than the slow one.
  const emDt = hours(t, s.affectAt);
  const logits = {} as Record<EmotionId, number>;
  const slow = {} as Record<EmotionId, number>;
  for (const id of EMOTION_IDS) {
    const dyn = cfg.dynamics[id];
    const beta = logit(dyn.baseline);
    const lamFast = Math.LN2 / Math.max(0.02, dyn.halfLifeHours * a.fastRatio);
    const lamSlow = Math.LN2 / Math.max(0.02, dyn.halfLifeHours * a.slowRatio);
    const fPrev = s.logits[id] - beta - s.slow[id];
    const sSlow = relax(s.slow[id], 0, lamSlow, emDt);
    const fNow = relax(fPrev, 0, lamFast, emDt);
    slow[id] = sSlow;
    logits[id] = clamp(beta + fNow + sSlow, -30, 30);
  }
  w = { ...w, logits, slow };

  // Process S: Borbély / Daan-Beersma-Borbély exponential approach to S∞ or S0.
  if (mode !== 'hold') {
    const slDt = hours(t, s.sleepAt);
    const tau = mode === 'asleep' ? cfg.sleep.tauSleep : cfg.sleep.tauWake;
    const target = mode === 'asleep' ? cfg.sleep.floor : cfg.sleep.ceiling;
    w = { ...w, S: relax(w.S, target, 1 / tau, slDt) };
  }

  // Friction decay (independent scalar, own half-life).
  const frDt = hours(t, s.frictionAt);
  w = { ...w, friction: relax(w.friction, 0, Math.LN2 / cfg.friction.halfLifeHours, frDt) };

  // Mood drift: LINEAR decline under low stimulation (Jangraw et al. 2023,
  // Nature Human Behaviour: −13.8% mood in 7.3 min at rest), bounded at −1.
  // Kept out of logits; read-out projection only.
  const drDt = hours(t, s.driftAt);
  w = { ...w, drift: linearDrift(w.drift, a.driftPerHour, drDt) };

  // 2. PULSES — one global affect cap; doses add through saturating maps.
  // Antecedent reappraisal attenuates this step's impulses before they are
  // damped and coupled (Gross 1998/2002); no event → factor 1, unchanged.
  w = applyAffect(w, collectPulses(list, a.dampK, reappraisalFactor(list)), cfg);
  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.kind === 'sleepDose' || ev.kind === 'sleepRelief' || ev.kind === 'frictionDose' || ev.kind === 'outputs') {
      w = applyPulse(w, ev, cfg);
    }
  }
  // Mood-congruent recovery: signed valence drive moves drift toward neutral.
  // Positive events lift it; negative events push it further down (bounded at −1).
  if (w.drive !== 0) {
    w = { ...w, drift: clamp(w.drift + w.drive * a.moodRecovery, -1, 0) };
  }

  // 3. OBSERVE.
  const intensities = {} as Record<EmotionId, number>;
  let vSum = 0;
  let arSum = 0;
  let mass = 0;
  for (const id of EMOTION_IDS) {
    const pos = AFFECT_POSITIONS[id];
    // Drift projects onto valence: negative drift lowers pleasant emotions and
    // lifts unpleasant ones — the single read-out channel of mood drift.
    const readout = w.logits[id] + a.driftGain * w.drift * pos.valence;
    const intensity = sigmoid(readout);
    intensities[id] = intensity;
    mass += intensity;
    vSum += pos.valence * intensity;
    arSum += pos.arousal * intensity;
  }
  // Intensity-weighted circumplex centroid, mean-centered: no ad-hoc offsets,
  // and drift influences valence through ONE channel only (the readout above).
  const valence = mass > 0 ? clamp(vSum / mass - CIRCUMPLEX_ORIGIN.valence, -1, 1) : 0;
  const arousal = mass > 0 ? clamp(arSum / mass - CIRCUMPLEX_ORIGIN.arousal, -1, 1) : 0;

  // Circadian alerting peaks at alertPeakHour → sleepiness minimal then, maximal 12h later.
  const circ = circadian(w.localHour, cfg.sleep.alertPeakHour);
  const sleepiness = clamp(w.S - cfg.sleep.circadianAmplitude * circ, cfg.sleep.floor, cfg.sleep.ceiling);

  // 4. CLOCKS.
  const next: CoreState = {
    logits: w.logits, slow: w.slow, S: w.S, friction: w.friction, drift: w.drift,
    affectAt: later(t, s.affectAt), sleepAt: later(t, s.sleepAt),
    frictionAt: later(t, s.frictionAt), driftAt: later(t, s.driftAt),
  };
  return { state: next, intensities, sleepiness, coreAffect: { valence, arousal }, applied: w.applied, ignored: w.ignored };
}
