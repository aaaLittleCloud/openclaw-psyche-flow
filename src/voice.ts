/**
 * openclaw-psyche-flow — output tendency scores, one per medium.
 *
 * Voice follows an effort-saving rule: a tired or strongly aroused agent leans toward voice — an
 * expression preference, not a fatigue-cost difference (voice and text share one per-character
 * rate by default). Stickers follow a social rule: joy and surprise invite them,
 * anger/sadness/fear/disgust suppress them; sleepiness plays no part. Each score is a deterministic
 * 0..100 value from the emotion distribution (voice also from sleepiness). The two weight tables
 * are complementary per emotion: for every emotion w_voice + w_sticker ≤ 0.94, so voice + sticker
 * is strictly < 1 and the two send quotas can never exceed one share of the window. prompts.ts
 * turns each score into a 0..6 send quota — never a displayed probability and never a command.
 * Pure, never throws.
 */
import { clamp } from './utils.js';
import { normalizeEmotions, EMOTION_IDS, type EmotionMap, type EmotionId } from './emotions.js';

/**
 * Voice weights (effort-saving): strong/high-arousal emotions and calm raise the pull toward voice.
 * Paired with sticker weights below so each emotion's two weights sum to at most 0.94 (< 1).
 */
const VOICE_WEIGHTS: Record<EmotionId, number> = {
  joy: 0.43,
  sadness: 0.42,
  anger: 0.92,
  fear: 0.30,
  surprise: 0.45,
  disgust: 0.08,
  contempt: 0.15,
  calm: 0.40,
};

/**
 * Sticker weights (social): joy/surprise invite stickers; anger/fear/sadness/disgust suppress them.
 * Paired with voice weights above so each emotion's two weights sum to at most 0.94 (< 1).
 */
const STICKER_WEIGHTS: Record<EmotionId, number> = {
  joy: 0.51,
  surprise: 0.49,
  calm: 0.30,
  contempt: 0.20,
  disgust: 0.10,
  sadness: 0.06,
  fear: 0.04,
  anger: 0.02,
};

/** Sleepiness mapping range for voice: sleepiness 0..100 → 50..100. */
const SLEEPINESS_MAP_MIN = 50;
const SLEEPINESS_MAP_MAX = 100;

/**
 * Upper bound on the sum of the two raw scores. Per-emotion weights are complementary at ≤0.94,
 * so natural scores sum to ≤94; schedule gains may push the pair higher, and the injection layer
 * scales both back to this cap so their rounded quotas still sum to ≤6.
 */
export const COMBINED_SCORE_CAP = 94;

/** Weighted emotion share (0..1) with a given weight table; normalizeEmotions guarantees Σ share = 1. */
function weightedScore(weights: Record<EmotionId, number>, emotions: unknown): number {
  const dist = normalizeEmotions(emotions) as EmotionMap;
  let score = 0;
  for (const id of EMOTION_IDS) score += (weights[id] ?? 0) * dist[id];
  return score;
}

/**
 * Voice-tendency score (integer 0..100), effort-saving:
 * score = Σ wᵢ·emotionᵢ; tendency = round(score × (50 + sleepiness/2)), clamped 0..100.
 * sleepiness 0 → multiplier 50, sleepiness 100 → multiplier 100 (at most doubled).
 */
export function voiceProbability(emotions: unknown, sleepiness: unknown): number {
  const score = weightedScore(VOICE_WEIGHTS, emotions);
  const s = clamp(Number(sleepiness), 0, 100);
  const mapped = SLEEPINESS_MAP_MIN + (s / 100) * (SLEEPINESS_MAP_MAX - SLEEPINESS_MAP_MIN);
  return Math.round(clamp(score * mapped, 0, 100));
}

/**
 * Sticker-tendency score (integer 0..100), social: score = Σ wᵢ·emotionᵢ × 100, clamped 0..100.
 * No sleepiness term — sticker urge tracks sociable mood, not tiredness.
 */
export function stickerProbability(emotions: unknown): number {
  return Math.round(clamp(weightedScore(STICKER_WEIGHTS, emotions) * 100, 0, 100));
}
