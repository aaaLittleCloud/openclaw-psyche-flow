/**
 * PsycheFlow bridge — the single orchestration point for one turn.
 *
 * One turn = collect inputs -> adapt (four gates) -> ONE core.step() -> freeze a
 * BridgeOutput. The host never calls step() itself and never re-derives emotion from
 * logits; it consumes the frozen snapshot only. This makes double-advancement and
 * a "second set of mathematics" structurally impossible.
 *
 * Rate changes (PRC phase, use-dependent tauWake) are applied on a per-step cfg
 * COPY; the core config is NEVER mutated and the core knows no host concept.
 * Process S has exactly ONE driver — the core's drift. An awake activity speeds
 * or slows that rise, never injects a second dose; sleep recovery belongs solely
 * to tauSleep, so negative pulses are suppressed in a sleep slot.
 */
import { clamp, step, type CoreState, type CoreConfig, type CoreOutput, type CoreEvent } from '../core/index.js';
import { adapt, type AdaptContext } from './adapter.js';
import type { ActivityPlan } from './activity.js';
import type { BridgeRuntimeState, BridgeOutput, PsycheInput } from './types.js';

export interface AdvanceInput {
  /** Persisted core state at the start of this turn. */
  core: CoreState;
  /** Persisted bridge runtime (phase, de-dup records, relations) at turn start. */
  runtime: BridgeRuntimeState;
  /** Resolved core config for this agent (already Big Five expanded). */
  config: CoreConfig;
  /** This turn's external inputs, already translated into PsycheInput[] by the host. */
  inputs: PsycheInput[];
  now: number;
  /** Local clock hour (0..24) computed by the host from its timezone. */
  localHour: number;
  /**
   * Lawful mapping of the active schedule slot. Supplies the sleep-wake mode and
   * an optional entraining cue; awake load modulates tauWake on a config COPY.
   * No second homeostatic dose is ever injected — that would double-drive S.
   */
  plan?: ActivityPlan | null;
  /** True only at a cue's onset, so the PRC fires once rather than every turn. */
  cueOnset?: boolean;
  /** Stable slot identity for the once-per-day cue ledger (e.g. schedule item id). */
  cueKey?: string | null;
}

export interface AdvanceResult {
  /** New core state to persist. */
  core: CoreState;
  /** New bridge runtime to persist (phase, de-dup records, relations updated). */
  runtime: BridgeRuntimeState;
  /** Frozen snapshot shared by every renderer this turn. */
  output: BridgeOutput;
}

const DAY_MS = 86_400_000;

/** Wrap an hour into [0,24). */
function wrapHour(h: number): number {
  const n = Number.isFinite(h) ? h : 0;
  return ((n % 24) + 24) % 24;
}

/**
 * The ONLY transition a host may invoke. Pure: no store, no config source, no clock.
 * Exactly one step() runs, with the phase-shifted config and all adapted events merged.
 */
export function advance(input: AdvanceInput): AdvanceResult {
  const now = Number.isFinite(input.now) ? input.now : Date.now();
  const plan = input.plan ?? null;

  // The schedule contributes lawful PsycheInputs, never a second S dose:
  // an explicit sleep-wake state, and an entraining cue at its onset only.
  const inputs: PsycheInput[] = [...(input.inputs ?? [])];
  if (plan?.sleepMode === 'asleep') inputs.push({ kind: 'sleepState', at: now, mode: 'asleep' });

  // One entraining cue per slot per day: the onset window alone could span several
  // turns, so a persisted ledger enforces the "discrete cue" assumption of a PRC.
  let cueFired = false;
  const cueKey = typeof input.cueKey === 'string' && input.cueKey !== '' ? input.cueKey : null;
  const lastCue = cueKey ? Number(input.runtime?.cueAt?.[cueKey]) : NaN;
  const cueDue = cueKey && input.cueOnset === true
    && (!Number.isFinite(lastCue) || now - lastCue >= DAY_MS);
  if (plan?.zeitgeber && cueDue) {
    inputs.push({ kind: 'zeitgeber', at: now, type: plan.zeitgeber, intensity: 1 });
    cueFired = true;
  }

  const ctx: AdaptContext = { now, localHour: input.localHour };
  const adapted = adapt(inputs, input.runtime, ctx);
  if (cueFired && cueKey) adapted.runtime.cueAt[cueKey] = now;

  // Everything that changes a RATE is applied on a CONFIG COPY: the PRC shifts
  // the alerting peak, and an awake activity modulates tauWake (use-dependent
  // synaptic homeostasis). The core's single drift law still owns S — awake S
  // approaches the ceiling, asleep S the floor. No additive dose, no double
  // counting, and no way for an awake slot to make S fall.
  const tauFactor = plan && plan.sleepMode === null ? plan.tauWakeFactor : 1;
  const needCopy = adapted.runtime.phaseOffset !== 0 || tauFactor !== 1;
  const cfg: CoreConfig = !needCopy ? input.config : {
    ...input.config,
    sleep: {
      ...input.config.sleep,
      alertPeakHour: adapted.runtime.phaseOffset === 0
        ? input.config.sleep.alertPeakHour
        : wrapHour(input.config.sleep.alertPeakHour + adapted.runtime.phaseOffset),
      tauWake: input.config.sleep.tauWake * tauFactor,
    },
  };

  const events: CoreEvent[] = [...adapted.events, { kind: 'localHour' as const, hour: input.localHour }];
  // A same-step sleepRelief would double-count recovery already owned by tauSleep.
  // Suppress negative homeostatic pulses while asleep; positive pressure still applies.
  const asleep = events.some((e) => e.kind === 'sleepTarget' && e.mode === 'asleep');
  const effective = asleep ? events.filter((e) => e.kind !== 'sleepRelief') : events;
  const coreOut: CoreOutput = step(input.core, now, cfg, effective);

  // Masking is display-only: correct the read-out, never the homeostatic S.
  const displaySleepiness = clamp(
    coreOut.sleepiness + adapted.masking,
    input.config.sleep.floor,
    input.config.sleep.ceiling,
  );

  const output: BridgeOutput = Object.freeze({
    core: coreOut,
    displaySleepiness,
    regulation: adapted.regulation,
    // Expression-layer only: never a core state, never re-stepped downstream.
    relation: adapted.relation,
  });

  return { core: coreOut.state, runtime: adapted.runtime, output };
}
