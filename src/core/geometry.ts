/**
 * PsycheFlow core — affective geometry.
 *
 * Two structures from the quantitative literature, deliberately kept separate:
 *
 * 1. CORE AFFECT (Russell 1980/2003; Barrett & Russell 1998, JPSP 74(4):970).
 *    Valence and arousal are treated as an orthogonal plane; Watson & Tellegen
 *    (1985) rotate the same plane 45° into PA/NA, which is why positive and
 *    negative affect can co-occur. The eight positions below are CONVENTIONAL
 *    prototype placements (🟡 rough literature consensus, 🔴 exact numbers):
 *    where basic emotions sit on the circumplex is itself debated (Russell 2003;
 *    Barrett 2006), so these are engineering anchors, not measured individual
 *    data. They are used for read-out and projection consistently; no second
 *    V-shape term is added, since each anchor already carries its arousal.
 *
 * 2. EMOTION RELATIONS (Plutchik's wheel). The eight primaries are 45° apart;
 *    opposites are 180° apart. A delta on emotion i spreads to emotion j by
 *    cos(θ_i − θ_j): adjacent emotions co-occur (+0.71), opposites suppress (−1).
 *    This cos kernel is a SMOOTH HEURISTIC derived from wheel distance, NOT a
 *    measured co-occurrence matrix; it replaces the old four hard-coded κ pairs
 *    and reproduces "bittersweet" without a special case.
 *
 * No host imports. All functions total.
 */
import { num } from './math.js';

/** Plutchik's eight primaries, canonical wheel order (each 45° apart). */
export const EMOTION_IDS = Object.freeze([
  'joy', 'trust', 'fear', 'surprise', 'sadness', 'disgust', 'anger', 'anticipation',
] as const);
export type EmotionId = (typeof EMOTION_IDS)[number];

export const EMOTION_NAMES: Readonly<Record<EmotionId, string>> = Object.freeze({
  joy: 'Joy', trust: 'Trust', fear: 'Fear', surprise: 'Surprise',
  sadness: 'Sadness', disgust: 'Disgust', anger: 'Anger', anticipation: 'Anticipation',
});

export interface AffectPoint {
  /** Russell valence, −1 (unpleasant) .. +1 (pleasant). */
  valence: number;
  /** Russell arousal, −1 (calm/sleepy) .. +1 (excited/tense). */
  arousal: number;
}

/**
 * Conventional circumplex placements on the unit square — engineering anchors
 * (🟡 ordering, 🔴 numbers), NOT "measured" coordinates and not fitted data.
 * Basic emotions have no unique location on Russell's plane (Russell 2003;
 * Barrett 2006); these are a self-consistent choice used identically for the
 * read-out centroid and the Russell→Plutchik projection. Surprise is the most
 * activating, sadness the least; joy high-arousal/pleasant, trust mildly so.
 */
export const AFFECT_POSITIONS: Readonly<Record<EmotionId, AffectPoint>> = Object.freeze({
  joy: { valence: 0.80, arousal: 0.55 },
  trust: { valence: 0.65, arousal: 0.05 },
  fear: { valence: -0.65, arousal: 0.85 },
  surprise: { valence: 0.05, arousal: 0.90 },
  sadness: { valence: -0.80, arousal: -0.55 },
  disgust: { valence: -0.70, arousal: 0.05 },
  anger: { valence: -0.70, arousal: 0.75 },
  anticipation: { valence: 0.45, arousal: 0.35 },
});

/** Wheel angle at a canonical index: index × 45°, with index 0 at joy. */
const angleAt = (index: number): number => (index * Math.PI) / 4;

/** Wheel angle for an emotion id. */
export function wheelAngle(id: EmotionId): number {
  return angleAt(EMOTION_IDS.indexOf(id));
}

/** Plutchik opposite = four sectors away (180°). */
export function oppositeOf(id: EmotionId): EmotionId {
  return EMOTION_IDS[(EMOTION_IDS.indexOf(id) + 4) % 8];
}

/**
 * Cross-emotion coupling from angular distance on the wheel (HEURISTIC):
 * W(i,i) = 1; W(i,j) = cos(θ_i − θ_j) for i≠j.
 * `coupling` ∈ [0,1] scales the off-diagonal: 0 → fully independent intensities,
 * 1 → full Plutchik structure. Always symmetric; diagonal always 1.
 */
export function couplingMatrix(coupling: unknown): number[][] {
  const k = num(coupling, 0.6, 0, 1);
  const n = EMOTION_IDS.length;
  const w: number[][] = [];
  for (let i = 0; i < n; i += 1) {
    const row: number[] = [];
    for (let j = 0; j < n; j += 1) {
      row.push(i === j ? 1 : k * Math.cos(angleAt(i) - angleAt(j)));
    }
    w.push(row);
  }
  return w;
}

/** Canonical index of an emotion id, or −1 when unknown. */
export function emotionIndex(id: unknown): number {
  return typeof id === 'string' ? EMOTION_IDS.indexOf(id as EmotionId) : -1;
}
