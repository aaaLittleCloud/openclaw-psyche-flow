/**
 * PsycheFlow bridge — host config -> CoreConfig.
 *
 * The host expresses personality as a named Big-Five profile or a raw five-vector,
 * plus optional per-system overrides. The core receives ONLY a complete CoreConfig.
 * Field names here match the core (personality / dynamics / affect / sleep /
 * friction); the old affectCfg / sleepinessCfg / irritationCfg names are gone.
 */
import { coreConfigFor, mergeCoreConfig, type CoreConfig } from '../core/index.js';

/** Host-facing model configuration, all names aligned with the core. */
export interface ModelConfigInput {
  /** ProfileId or a partial/full Big Five vector. */
  personality?: unknown;
  /** Per-emotion baseline / half-life overrides. */
  dynamics?: unknown;
  /** Affect dynamics overrides (coupling, gains, drift...). */
  affect?: unknown;
  /** Homeostatic / circadian overrides. */
  sleep?: unknown;
  /** Friction overrides. */
  friction?: unknown;
}

/** Resolve a profile or vector into a full CoreConfig, then apply explicit overrides. */
export function toCoreConfig(input: ModelConfigInput, base?: CoreConfig): CoreConfig {
  const seed = base ?? coreConfigFor(input.personality);
  return mergeCoreConfig(seed, {
    personality: input.personality,
    dynamics: input.dynamics,
    affect: input.affect,
    sleep: input.sleep,
    friction: input.friction,
  });
}

/** Whether a raw value is one of the core's recognized profiles or a Big-Five vector. */
export function isModelConfigInput(raw: unknown): raw is ModelConfigInput {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw);
}
