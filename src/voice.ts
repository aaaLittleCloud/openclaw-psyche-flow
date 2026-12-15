/**
 * openclaw-psyche-flow — voice output (voiceOutput).
 *
 * When voiceOutput is enabled, compute a deterministic voice-tendency score (0..100) from the
 * 8-emotion distribution and sleepiness, and inject it as a hint (voiceHint in prompts.ts) — a
 * tendency score, not a sampled probability and not a command. The plugin cannot force the model to
 * send voice, but stating the tendency lets the model weigh it itself. Model (no constant term, no
 * piecewise, linear regression):
 *   score      = Σ wᵢ · emotionᵢ          (all 8 emotions enter the equation as linear terms; calm weight 0.5)
 *   tendency   = round(score × mapped)    (mapped = sleepiness 0..100 linearly mapped to 50..100)
 * More sleepiness → higher tendency, but not zero when awake (multiplier floor 50). Pure, never throws.
 */
import { clamp } from './utils.js';
import { normalizeEmotions, EMOTION_IDS, type EmotionMap, type EmotionId } from './emotions.js';

/** 8-emotion weights (linear terms; calm weight 0.5 as the base voice tendency). */
const EMOTION_WEIGHTS: Record<EmotionId, number> = {
  joy: 0.8,
  sadness: 0.7,
  anger: 1.0,
  fear: 0.4,
  surprise: 0.9,
  disgust: 0.1,
  contempt: 0.3,
  calm: 0.5,
};

/** Sleepiness mapping range: sleepiness 0..100 → 50..100. */
const SLEEPINESS_MAP_MIN = 50;
const SLEEPINESS_MAP_MAX = 100;

/**
 * Voice-tendency score (integer 0..100):
 * score = Σ wᵢ·emotionᵢ; tendency = round(score × (50 + sleepiness/2)), clamped 0..100.
 * sleepiness 0 → multiplier 50, sleepiness 100 → multiplier 100 (at most doubled).
 */
export function voiceProbability(emotions: unknown, sleepiness: unknown): number {
  const dist = normalizeEmotions(emotions) as EmotionMap;
  let score = 0;
  for (const id of EMOTION_IDS) {
    score += (EMOTION_WEIGHTS[id] ?? 0) * dist[id];
  }
  const s = clamp(Number(sleepiness), 0, 100);
  const mapped = SLEEPINESS_MAP_MIN + (s / 100) * (SLEEPINESS_MAP_MAX - SLEEPINESS_MAP_MIN);
  return Math.round(clamp(score * mapped, 0, 100));
}
