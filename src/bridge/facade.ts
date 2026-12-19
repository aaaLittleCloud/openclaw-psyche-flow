/**
 * PsycheFlow bridge — the single orchestration point for one turn.
 *
 * One turn = collect inputs -> adapt (three gates) -> ONE core.step() -> freeze a
 * BridgeOutput. The host never calls step() itself and never re-derives情绪 from
 * logits; it consumes the frozen snapshot only. This makes double-advancement and
 * a "second set of mathematics" structurally impossible.
 *
 * The PRC phase channel is applied by building a per-step cfg' whose alerting
 * peak is shifted by the persisted phaseOffset. The core config object itself is
 * NEVER mutated, and the core has no idea a phase offset exists.
 */
import { clamp, step, type CoreState, type CoreConfig, type CoreOutput } from '../core/index.js';
import { adapt, type AdaptContext } from './adapter.js';
import type { BridgeRuntimeState, BridgeOutput, PsycheInput } from './types.js';

export interface AdvanceInput {
  /** Persisted core state at the start of this turn. */
  core: CoreState;
  /** Persisted bridge runtime (phase + habituation) at the start of this turn. */
  runtime: BridgeRuntimeState;
  /** Resolved core config for this agent (already Big Five expanded). */
  config: CoreConfig;
  /** This turn's external inputs, already translated into PsycheInput[] by the host. */
  inputs: PsycheInput[];
  now: number;
  /** Local clock hour (0..24) computed by the host from its timezone. */
  localHour: number;
}

export interface AdvanceResult {
  /** New core state to persist. */
  core: CoreState;
  /** New bridge runtime to persist (phase advanced, habituation updated). */
  runtime: BridgeRuntimeState;
  /** Frozen snapshot shared by every renderer this turn. */
  output: BridgeOutput;
}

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
  const ctx: AdaptContext = { now, localHour: input.localHour };
  const adapted = adapt(input.inputs ?? [], input.runtime, ctx);

  // PRC channel: shift the alerting peak by the accumulated phase, on a COPY.
  const cfg: CoreConfig = adapted.runtime.phaseOffset === 0
    ? input.config
    : {
      ...input.config,
      sleep: {
        ...input.config.sleep,
        alertPeakHour: wrapHour(input.config.sleep.alertPeakHour + adapted.runtime.phaseOffset),
      },
    };

  // ONE step for the whole turn: modes + pulses + affect cap settled together.
  const coreOut: CoreOutput = step(input.core, now, cfg, adapted.events);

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
  });

  return { core: coreOut.state, runtime: adapted.runtime, output };
}
