/**
 * PsycheFlow bridge — the ONLY contract between the host world and the scientific core.
 *
 * The host may express itself in exactly five input forms. Everything else is
 * rejected at this boundary. The adapter turns these into the core's single
 * vocabulary (CoreEvent[]); the core itself stays untouched and host-agnostic.
 *
 * Evidence anchors (structure, not coefficients):
 *  - AffectInput carries event time + Russell coordinates: event-contingent EMA
 *    outperforms interval/retrospective sampling (Stone & Shiffman 1994).
 *  - RetrospectiveInput keeps ONLY peak/end: remembered affect ≈ (peak+end)/2
 *    and duration is neglected (Kahneman 2000 peak-end rule).
 *  - ZeitgeberInput splits phase (PRC; Khalsa 2003) from masking (Duffy 1996):
 *    they act on different channels and must not be conflated.
 *  - RegulationInput never enters core state: regulation changes behavioral /
 *    physiological inertia but not subjective-feeling inertia (Koval 2015).
 *  - No text->emotion inference: incremental emotion is near-unpredictable from
 *    message text (SemEval-2026 Task 2: r≈0.62 vs zero-baseline r≈0.615).
 */
import type { EmotionId, CoreOutput } from '../core/index.js';

export type InputSource = 'self' | 'cron';

/**
 * Direct discrete Plutchik deltas (the host's native tool/event form).
 * Bypasses the Russell projection: each key maps straight to a core affectSet
 * entry. This is the lossless way to feed existing psyche_feel / cron deltas.
 */
export interface AffectDeltaInput {
  kind: 'affectDelta';
  at: number;
  deltas: Partial<Record<EmotionId, number>>;
  source: InputSource;
}

/** Momentary, event-contingent affect sample on Russell's valence x arousal plane. */
export interface AffectInput {
  kind: 'affect';
  /** Event moment (ms). Mandatory: EMA immediacy is the whole point. */
  at: number;
  /** Russell valence, -1 (unpleasant) .. +1 (pleasant). */
  valence: number;
  /** Russell arousal, -1 (calm) .. +1 (excited). */
  arousal: number;
  /** Optional Plutchik projection hints (at most 3). Coordinates remain primary. */
  labels?: EmotionId[];
  source: InputSource;
}

/** Retrospective episode report, encoded strictly as peak + end (duration neglected). */
export interface RetrospectiveInput {
  kind: 'retrospective';
  at: number;
  /** Reported duration in minutes — carried for display, NOT used as a weight. */
  window: number;
  /** Signed peak intensity, -1..1. */
  peak: number;
  /** Signed end intensity, -1..1. */
  end: number;
  /** Overall remembered valence sign, -1..1. */
  valence: number;
}

/** A saturating homeostatic / friction dose (e.g. a fired event's sleepinessDelta). */
export interface DoseInput {
  kind: 'dose';
  at: number;
  /** Homeostatic pressure points; negative is ignored by the core (doses are non-negative). */
  sleep?: number;
  /** Friction points. */
  friction?: number;
}

export type ZeitgeberType = 'light' | 'exercise' | 'meal' | 'social' | 'sleep' | 'wake';

/** A circadian time cue. Phase effect and alerting (masking) effect are distinct. */
export interface ZeitgeberInput {
  kind: 'zeitgeber';
  at: number;
  type: ZeitgeberType;
  /** Cue strength, 0..1. */
  intensity: number;
}

/** One completed turn's output counts — the sole state-closing feedback channel. */
export interface OutputInput {
  kind: 'output';
  /** Idempotency key handled by the host store; carried here for traceability. */
  runId: string;
  text: number;
  voice: number;
  sticker: number;
  media: number;
}

export type RegulationStrategy = 'reappraisal' | 'suppression';

/** Expression-layer regulation; changes rendering style, never core state. */
export interface RegulationInput {
  kind: 'regulation';
  strategy: RegulationStrategy;
}

export type PsycheInput =
  | AffectDeltaInput
  | AffectInput
  | RetrospectiveInput
  | ZeitgeberInput
  | DoseInput
  | OutputInput
  | RegulationInput;

/** Per-emotion repetition bookkeeping for the habituation gate. */
export interface HabituationRecord {
  at: number;
  count: number;
}

/**
 * Extra host-side runtime the core does not own. Persisted beside CoreState so
 * circadian phase history and repetition sensitivity survive restarts.
 */
export interface BridgeRuntimeState {
  version: 1;
  /** Accumulated PRC phase shift in hours; added to the alerting peak each step. */
  phaseOffset: number;
  /** Per-emotion recency/count for the habituation gate. */
  habituation: Record<string, HabituationRecord>;
}

/** Frozen per-turn snapshot handed to every renderer. Never re-stepped downstream. */
export interface BridgeOutput {
  /** The core's observable output for this one step. */
  core: CoreOutput;
  /** Core sleepiness plus the display-only masking correction, clamped to scale. */
  displaySleepiness: number;
  /** Regulation strategy in force this turn, if any. */
  regulation: RegulationStrategy | null;
}
