/**
 * PsycheFlow bridge — the ONLY contract between the host world and the scientific core.
 *
 * The host may express itself in exactly seven input forms. Everything else is
 * rejected at this boundary. The adapter turns these into the core's single
 * vocabulary (CoreEvent[]); the core itself stays untouched and host-agnostic.
 *
 * Evidence anchors (structure, not coefficients):
 *  - AffectInput carries event time + Russell coordinates: event-contingent EMA
 *    outperforms interval/retrospective sampling (Stone & Shiffman 1994).
 *  - RetrospectiveInput keeps ONLY peak/end: remembered affect ≈ (peak+end)/2
 *    and duration is neglected (Kahneman 2000 peak-end rule).
 *  - ZeitgeberInput is an ENTRAINING cue only (light/exercise/meal/social). It
 *    splits entrainment (phase shifting) from masking. Entrainment moves the
 *    clock's phase via a PRC (Khalsa 2003); masking is the immediate, superposed
 *    effect of an exogenous stimulus on the output and does NOT move the clock
 *    (Aschoff 1960; Mrosovsky & Hattar 2003). Distinct channels.
 *  - SleepStateInput carries the sleep-wake BEHAVIOURAL state, which is an output
 *    of the circadian system, not an entraining cue. It selects the Process-S
 *    mode; it must not masquerade as a zeitgeber (hence the separate kind).
 *  - RegulationInput: reappraisal is antecedent-focused (Gross & John 2003) and
 *    attenuates same-step affect impulses inside the core; suppression is
 *    response-focused and only changes expression, never core state.
 *  - Relation* inputs carry a partner-specific relational state (Fiske 1992
 *    relation type; Brennan/Clark/Shaver 1998 anxiety x avoidance orientation;
 *    Altman & Taylor 1973 disclosure depth). They are translated into the SAME
 *    CoreEvent vocabulary — the core never learns a relationship exists. The
 *    human literature is a design prior, not evidence about an AI's feelings.
 *  - No text->emotion inference: this plugin never guesses affect from message
 *    text. That is a product decision, not an empirical claim — no citation is
 *    implied here, and the host supplies deltas only through explicit tools.
 */
import type { EmotionId, CoreOutput } from '../core/index.js';
import type { RelationalModel, RelationalEventType, RelationalState, RelationalExpression } from './relation.js';

export type { RelationalModel, RelationalEventType, RelationalState, RelationalExpression };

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
  /** Signed homeostatic dose: positive adds pressure, negative relieves it toward the floor. */
  sleep?: number;
  /** Friction points. */
  friction?: number;
}

/**
 * Entraining cues only. Sleep/wake are deliberately NOT here: they are an output
 * of the circadian system (a behavioural state), not a stimulus that entrains it.
 */
export type ZeitgeberType = 'light' | 'exercise' | 'meal' | 'social';

/** A circadian entraining cue. Phase effect and alerting (masking) effect are distinct. */
export interface ZeitgeberInput {
  kind: 'zeitgeber';
  at: number;
  type: ZeitgeberType;
  /** Cue strength, 0..1. */
  intensity: number;
}

/**
 * Sleep-wake behavioural state — selects the Process-S mode (recovery via τs
 * while asleep, pressure accumulation via τw while awake). Distinct from a
 * zeitgeber because it does not phase-shift or mask the clock.
 */
export interface SleepStateInput {
  kind: 'sleepState';
  at: number;
  mode: 'asleep' | 'awake';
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

/**
 * Emotion regulation (Gross 1998/2002). `reappraisal` is antecedent-focused:
 * strength 0..1 attenuation applied to this turn's affect impulses via the
 * core's reappraisal gate. `suppression` is response-focused: expression only,
 * never a core event. Both also set the rendering style.
 */
export interface RegulationInput {
  kind: 'regulation';
  strategy: RegulationStrategy;
  /** Attenuation strength for reappraisal (0..1); ignored for suppression. */
  strength?: number;
}

/**
 * Declare or update a partner. The ECR-style orientation is per-partner:
 * Bartholomew & Horowitz (1991) assess peer and family representations
 * independently, so a single global "attachment type" would be a category error.
 * Supplied fields replace; omitted fields are preserved.
 */
export interface RelationDefineInput {
  kind: 'relationDefine';
  partnerId: string;
  label?: string;
  /** Fiske (1992) model. If omitted, inferred from `label` or defaults to equality. */
  model?: RelationalModel;
  /** ECR anxiety normalized to 0..1. Omitted = unchanged. */
  anxiety?: number;
  /** ECR avoidance normalized to 0..1. Omitted = unchanged. */
  avoidance?: number;
}

/** One explicit relational event; the model reports it, never infers it from text. */
export interface RelationEventInput {
  kind: 'relationEvent';
  partnerId: string;
  type: RelationalEventType;
  /** 0..1, default 1. Strength of this relational cue. */
  intensity?: number;
}

/** Make an already-defined partner the current conversation partner. */
export interface RelationSelectInput {
  kind: 'relationSelect';
  partnerId: string;
}

/** Forget one partner entirely (including its relational history). */
export interface RelationRemoveInput {
  kind: 'relationRemove';
  partnerId: string;
}

export type PsycheInput =
  | AffectDeltaInput
  | AffectInput
  | RetrospectiveInput
  | ZeitgeberInput
  | SleepStateInput
  | DoseInput
  | OutputInput
  | RegulationInput
  | RelationDefineInput
  | RelationEventInput
  | RelationSelectInput
  | RelationRemoveInput;

/** Per-emotion report-recency/count for the input de-duplication gate (I/O hygiene). */
export interface HabituationRecord {
  at: number;
  count: number;
}

/**
 * Extra host-side runtime the core does not own. Persisted beside CoreState so
 * circadian phase history and report-repeat counts survive restarts.
 */
export interface BridgeRuntimeState {
  /** v3 adds a per-slot cue ledger so a daily entraining cue fires at most once a day. */
  version: 3;
  /** Accumulated PRC phase shift in hours; added to the alerting peak each step. */
  phaseOffset: number;
  /** Per-emotion recency/count for the input de-duplication gate (legacy field name). */
  habituation: Record<string, HabituationRecord>;
  /** Partner-specific relational states, keyed by a sanitized partnerId. */
  relations: Record<string, RelationalState>;
  /** The partner this turn addresses, or null when none was declared. */
  activePartnerId: string | null;
  /** Last-fire timestamp per entraining slot (slot key → ms). */
  cueAt: Record<string, number>;
}

/** Frozen per-turn snapshot handed to every renderer. Never re-stepped downstream. */
export interface BridgeOutput {
  /** The core's observable output for this one step. */
  core: CoreOutput;
  /** Core sleepiness plus the display-only masking correction, clamped to scale. */
  displaySleepiness: number;
  /** Regulation strategy in force this turn, if any. */
  regulation: RegulationStrategy | null;
  /** Expression-layer relational read-out; never a core state. */
  relation: RelationalExpression | null;
}
