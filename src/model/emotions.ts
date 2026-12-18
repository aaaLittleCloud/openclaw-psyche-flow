/**
 * PsycheFlow 1.0 — emotion model in logit space (Plutchik's eight primaries).
 *
 * State is eight unbounded logits; shares are softmax(logits). The simplex constraint is satisfied by
 * construction, so no projection, remainder or post-write sharpening is needed.
 *
 * THE EIGHT: Plutchik's eight primary emotions, arranged in four opposite pairs:
 *   joy↔sadness · trust↔disgust · fear↔anger · surprise↔anticipation.
 * Opposition is structural: a mood delta on one member is automatically counter-applied to its opposite,
 * so "one rises, the other eases" is a property of the math, not a request in the prompt.
 *
 * DECAY: every logit relaxes exponentially toward its baseline log b_i with time constant τ_i = h_i/ln2
 * (h_i = half-life hours). Baseline is a share, defaulting to a uniform 1/8 (a calm, undifferentiated
 * distribution); an agent can have a non-uniform temperament by configuring baselines. Exponential
 * relaxation satisfies the semigroup law, so splitting an interval never changes the result.
 *
 * DELTA: a reported value in [-1,1] is damped by tanh(k·d)/tanh(k) (odd, monotone, ±1 keeps full strength)
 * then mapped to a logit shift of GAIN·damped. The opposite logit gets the negative shift. All pure, no throw.
 */
import { clamp, num } from '../utils.js';

/** Plutchik's eight primaries, canonical order; each has exactly one opposite. */
export const EMOTION_IDS = Object.freeze([
  'joy', 'trust', 'fear', 'surprise', 'sadness', 'disgust', 'anger', 'anticipation',
] as const);
export type EmotionId = (typeof EMOTION_IDS)[number];
export type EmotionVector = Record<EmotionId, number>;

/** Fixed English display names (never caller-supplied). */
export const EMOTION_NAMES: Readonly<Record<EmotionId, string>> = Object.freeze({
  joy: 'Joy', trust: 'Trust', fear: 'Fear', surprise: 'Surprise',
  sadness: 'Sadness', disgust: 'Disgust', anger: 'Anger', anticipation: 'Anticipation',
});

/** Opposite pairs, symmetric. */
export const OPPOSITES: Readonly<Record<EmotionId, EmotionId>> = Object.freeze({
  joy: 'sadness', sadness: 'joy',
  trust: 'disgust', disgust: 'trust',
  fear: 'anger', anger: 'fear',
  surprise: 'anticipation', anticipation: 'surprise',
});

/** Per-emotion dynamics: baseline share and half-life in hours. */
export interface EmotionDynamics {
  /** Baseline share in (0,1); softmax target as the emotion decays. */
  baseline: number;
  /** Half-life in hours (0.1..720); smaller = faster return to baseline. */
  halfLifeHours: number;
}
export type EmotionDynamicsMap = Record<EmotionId, EmotionDynamics>;

/** Literature-anchored defaults: orienting/surprise fade fastest; trust/sadness persist longest. */
export const DEFAULT_DYNAMICS: Readonly<EmotionDynamicsMap> = Object.freeze({
  joy: { baseline: 0.125, halfLifeHours: 1.5 },
  trust: { baseline: 0.125, halfLifeHours: 8 },
  fear: { baseline: 0.125, halfLifeHours: 3.5 },
  surprise: { baseline: 0.125, halfLifeHours: 0.25 },
  sadness: { baseline: 0.125, halfLifeHours: 8 },
  disgust: { baseline: 0.125, halfLifeHours: 4.5 },
  anger: { baseline: 0.125, halfLifeHours: 3 },
  anticipation: { baseline: 0.125, halfLifeHours: 5 },
});

/** Damping and gain: k shapes the middle-range response; GAIN maps a damped delta to logit shift. */
export const DAMP_K = 2.5;
export const DELTA_GAIN = 1.0;
const DAMP_NORM = Math.tanh(DAMP_K);

export function dampedDelta(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.tanh(DAMP_K * clamp(n, -1, 1)) / DAMP_NORM;
}

/** Fresh neutral state: all logits at log(1/8) → uniform shares. */
export function neutralLogits(): EmotionVector {
  const l = Math.log(1 / EMOTION_IDS.length);
  return Object.fromEntries(EMOTION_IDS.map((id) => [id, l])) as EmotionVector;
}

/** Sanitize a stored logit vector: finite values, clamp magnitude, fill missing with neutral. */
export function sanitizeLogits(raw: unknown): EmotionVector {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  const neutral = Math.log(1 / EMOTION_IDS.length);
  const out = {} as EmotionVector;
  for (const id of EMOTION_IDS) {
    const n = Number(src[id]);
    out[id] = Number.isFinite(n) ? clamp(n, -20, 20) : neutral;
  }
  return out;
}

/** Sanitize dynamics config; baselines are renormalized to sum to 1. */
export function sanitizeDynamics(raw: unknown): EmotionDynamicsMap {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  const out = {} as EmotionDynamicsMap;
  const rawBaselines: Record<EmotionId, number> = {} as Record<EmotionId, number>;
  let total = 0;
  for (const id of EMOTION_IDS) {
    const item = (src[id] && typeof src[id] === 'object') ? src[id] as Record<string, unknown> : {};
    const b = num(item.baseline, DEFAULT_DYNAMICS[id].baseline, 0.001, 1);
    rawBaselines[id] = b;
    total += b;
    out[id] = {
      baseline: b,
      halfLifeHours: num(item.halfLifeHours, DEFAULT_DYNAMICS[id].halfLifeHours, 0.1, 720),
    };
  }
  // Normalize baselines so softmax target is a valid distribution even when the user supplies odd values.
  for (const id of EMOTION_IDS) out[id].baseline = rawBaselines[id] / total;
  return out;
}

/** Softmax of logits → shares summing exactly to 1 (full double precision). */
export function sharesOf(logits: unknown): EmotionVector {
  const l = sanitizeLogits(logits);
  let max = -Infinity;
  for (const id of EMOTION_IDS) max = Math.max(max, l[id]);
  const exps = {} as EmotionVector;
  let sum = 0;
  for (const id of EMOTION_IDS) {
    const e = Math.exp(l[id] - max);
    exps[id] = e;
    sum += e;
  }
  const out = {} as EmotionVector;
  for (const id of EMOTION_IDS) out[id] = exps[id] / sum;
  return out;
}

/**
 * Exponential relaxation of every logit toward its baseline logit over dt hours.
 * l_i ← log(b_i) + (l_i − log(b_i))·exp(−dt/τ_i), τ_i = h_i/ln2. Never throws.
 */
export function decayLogits(logits: unknown, dynamics: unknown, dtHours: number): EmotionVector {
  const l = sanitizeLogits(logits);
  const d = sanitizeDynamics(dynamics);
  const dt = Number.isFinite(dtHours) ? Math.max(0, dtHours) : 0;
  if (dt <= 0) return l;
  const out = {} as EmotionVector;
  for (const id of EMOTION_IDS) {
    const target = Math.log(d[id].baseline);
    const tau = d[id].halfLifeHours / Math.LN2;
    out[id] = target + (l[id] - target) * Math.exp(-dt / tau);
  }
  return out;
}

/** Mood deltas: accept at most `cap` emotions by |delta|; each shifts its own and its opposite's logit. */
export function applyMoodDeltas(
  logits: unknown,
  deltas: unknown,
  cap = 3,
): { logits: EmotionVector; applied: number; ignored: number } {
  const base = sanitizeLogits(logits);
  const src = (deltas && typeof deltas === 'object' && !Array.isArray(deltas))
    ? deltas as Record<string, unknown> : {};
  const limit = Math.max(0, Math.floor(Number(cap)) || 0);
  const candidates = EMOTION_IDS
    .map((id) => ({ id, raw: dampedDelta(src[id]) }))
    .filter((x) => x.raw !== 0)
    .sort((a, b) => Math.abs(b.raw) - Math.abs(a.raw) || EMOTION_IDS.indexOf(a.id) - EMOTION_IDS.indexOf(b.id));
  const accepted = candidates.slice(0, limit);
  const out = { ...base };
  for (const step of accepted) {
    const shift = DELTA_GAIN * step.raw;
    out[step.id] = clamp(out[step.id] + shift, -20, 20);
    const opp = OPPOSITES[step.id];
    out[opp] = clamp(out[opp] - shift, -20, 20);
  }
  return {
    logits: out,
    applied: accepted.length,
    ignored: candidates.length - accepted.length,
  };
}

/** Rank emotion ids by share descending; ties by canonical order. */
export function rankEmotions(logits: unknown, n = 3): Array<{ id: EmotionId; share: number }> {
  const shares = sharesOf(logits);
  const cap = Number.isInteger(n) ? Math.max(1, n) : 3;
  return EMOTION_IDS
    .map((id) => ({ id, share: shares[id] }))
    .sort((a, b) => b.share - a.share || EMOTION_IDS.indexOf(a.id) - EMOTION_IDS.indexOf(b.id))
    .slice(0, cap);
}
