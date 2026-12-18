/**
 * PsycheFlow — named temperament presets.
 *
 * A persona expands to a complete set of the three existing parameter groups: emotion dynamics,
 * sleepiness config and friction config. It introduces no new state and no new math — every value flows
 * through the same sanitizers and the same step() operator as a hand-written config. The five presets are
 * the four classical temperaments plus a flat neutral baseline.
 *
 * Expansion rule: the preset supplies the base; explicit fields in the same object override it. A persona
 * label is carried through config only for reporting; the authoritative values are the expanded groups.
 */
import { EMOTION_IDS, sanitizeDynamics, type EmotionDynamicsMap } from './emotions.js';
import { DEFAULT_SLEEPINESS_CFG, sanitizeSleepinessCfg, type SleepinessCfg } from './sleepiness.js';
import { DEFAULT_IRRITATION_CFG, sanitizeIrritationCfg, type IrritationCfg } from './irritation.js';

export const PERSONA_IDS = Object.freeze([
  'balanced', 'sanguine', 'melancholic', 'choleric', 'phlegmatic',
] as const);
export type PersonaId = (typeof PERSONA_IDS)[number];

export interface PersonaPreset {
  /** Model-facing short label. */
  label: string;
  dynamics: EmotionDynamicsMap;
  sleepinessCfg: SleepinessCfg;
  irritationCfg: IrritationCfg;
}

function makeDynamics(
  baseline: Record<(typeof EMOTION_IDS)[number], number>,
  halfLives: Record<(typeof EMOTION_IDS)[number], number>,
): EmotionDynamicsMap {
  return sanitizeDynamics(Object.fromEntries(
    EMOTION_IDS.map((id) => [id, { baseline: baseline[id], halfLifeHours: halfLives[id] }]),
  ));
}

export const PERSONAS: Readonly<Record<PersonaId, PersonaPreset>> = Object.freeze({
  balanced: {
    label: 'Balanced — even baseline, neutral',
    dynamics: makeDynamics(
      { joy: 0.125, trust: 0.125, fear: 0.125, surprise: 0.125, sadness: 0.125, disgust: 0.125, anger: 0.125, anticipation: 0.125 },
      { joy: 1.5, trust: 8, fear: 3.5, surprise: 0.25, sadness: 8, disgust: 4.5, anger: 3, anticipation: 5 },
    ),
    sleepinessCfg: DEFAULT_SLEEPINESS_CFG,
    irritationCfg: DEFAULT_IRRITATION_CFG,
  },
  sanguine: {
    label: 'Sanguine — upbeat, quick to recover',
    dynamics: makeDynamics(
      { joy: 0.26, trust: 0.16, fear: 0.07, surprise: 0.12, sadness: 0.06, disgust: 0.07, anger: 0.08, anticipation: 0.18 },
      { joy: 4, trust: 6, fear: 2, surprise: 0.3, sadness: 3, disgust: 3, anger: 2, anticipation: 4 },
    ),
    sleepinessCfg: sanitizeSleepinessCfg({ ...DEFAULT_SLEEPINESS_CFG, circadianAmplitude: 7, baselinePressureRate: 0.045 }),
    irritationCfg: sanitizeIrritationCfg({
      textPerChar: 0.035, voicePerChar: 0.035, stickerPerItem: 0.015, mediaPerItem: 0.7, halfLifeHours: 3,
    }),
  },
  melancholic: {
    label: 'Melancholic — introspective, slow to ease',
    dynamics: makeDynamics(
      { joy: 0.08, trust: 0.12, fear: 0.18, surprise: 0.09, sadness: 0.24, disgust: 0.12, anger: 0.07, anticipation: 0.10 },
      { joy: 2, trust: 8, fear: 10, surprise: 0.3, sadness: 14, disgust: 8, anger: 5, anticipation: 5 },
    ),
    sleepinessCfg: sanitizeSleepinessCfg({ ...DEFAULT_SLEEPINESS_CFG, circadianAmplitude: 9, baselinePressureRate: 0.04 }),
    irritationCfg: sanitizeIrritationCfg({
      textPerChar: 0.045, voicePerChar: 0.045, stickerPerItem: 0.018, mediaPerItem: 0.9, halfLifeHours: 7,
    }),
  },
  choleric: {
    label: 'Choleric — quick to flare, slow to cool',
    dynamics: makeDynamics(
      { joy: 0.12, trust: 0.10, fear: 0.08, surprise: 0.10, sadness: 0.10, disgust: 0.14, anger: 0.26, anticipation: 0.10 },
      { joy: 1.5, trust: 5, fear: 2, surprise: 0.25, sadness: 5, disgust: 3, anger: 1.2, anticipation: 3 },
    ),
    sleepinessCfg: sanitizeSleepinessCfg({ ...DEFAULT_SLEEPINESS_CFG, circadianAmplitude: 7, baselinePressureRate: 0.06 }),
    irritationCfg: sanitizeIrritationCfg({
      textPerChar: 0.08, voicePerChar: 0.08, stickerPerItem: 0.03, mediaPerItem: 1.6, halfLifeHours: 8,
    }),
  },
  phlegmatic: {
    label: 'Phlegmatic — steady, hard to ruffle',
    dynamics: makeDynamics(
      { joy: 0.16, trust: 0.24, fear: 0.09, surprise: 0.10, sadness: 0.10, disgust: 0.09, anger: 0.08, anticipation: 0.14 },
      { joy: 10, trust: 14, fear: 8, surprise: 1, sadness: 10, disgust: 8, anger: 10, anticipation: 10 },
    ),
    sleepinessCfg: sanitizeSleepinessCfg({ ...DEFAULT_SLEEPINESS_CFG, circadianAmplitude: 6, baselinePressureRate: 0.035 }),
    irritationCfg: sanitizeIrritationCfg({
      textPerChar: 0.02, voicePerChar: 0.02, stickerPerItem: 0.008, mediaPerItem: 0.4, halfLifeHours: 2.5,
    }),
  },
});

/** Valid persona id, or undefined when the field is absent/invalid (reported as custom). */
export function readPersona(raw: unknown): PersonaId | undefined {
  return typeof raw === 'string' && (PERSONA_IDS as readonly string[]).includes(raw)
    ? raw as PersonaId : undefined;
}

/** Fallback id for expansion: an invalid or absent persona takes the neutral baseline. */
export function parsePersona(raw: unknown): PersonaId {
  return readPersona(raw) ?? 'balanced';
}

/** Merge explicit emotion overrides field-by-field onto a persona's dynamics. */
export function mergeDynamics(base: EmotionDynamicsMap, explicit: unknown): unknown {
  const src = (explicit && typeof explicit === 'object' && !Array.isArray(explicit))
    ? explicit as Record<string, unknown> : {};
  const out = {} as Record<string, { baseline: number; halfLifeHours: number }>;
  for (const id of EMOTION_IDS) {
    const item = src[id] && typeof src[id] === 'object' && !Array.isArray(src[id])
      ? src[id] as Record<string, unknown> : {};
    out[id] = {
      baseline: 'baseline' in item ? Number(item.baseline) : base[id].baseline,
      halfLifeHours: 'halfLifeHours' in item ? Number(item.halfLifeHours) : base[id].halfLifeHours,
    };
  }
  return out;
}

/** Merge a flat explicit config object onto a persona's cfg. */
export function mergeCfg<T extends object>(base: T, explicit: unknown): Record<string, unknown> {
  const src = (explicit && typeof explicit === 'object' && !Array.isArray(explicit))
    ? explicit as Record<string, unknown> : {};
  return { ...base, ...src };
}

/**
 * Expand a persona label into concrete parameter groups.
 * The label is preserved in the output so config resolution can carry it for reporting.
 */
export function expandPersona<T extends Record<string, unknown>>(raw: T): T {
  if (!('persona' in raw)) return raw;
  const preset = PERSONAS[parsePersona(raw.persona)];
  return {
    ...raw,
    dynamics: mergeDynamics(preset.dynamics, raw.dynamics),
    sleepinessCfg: mergeCfg(preset.sleepinessCfg, raw.sleepinessCfg),
    irritationCfg: mergeCfg(preset.irritationCfg, raw.irritationCfg),
  };
}

/** One-line reporting string. */
export function personaLine(id: unknown): string {
  const known = readPersona(id);
  return known ? `Persona: ${known} — ${PERSONAS[known].label}.` : 'Persona: custom.';
}
