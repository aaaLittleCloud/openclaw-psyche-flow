/**
 * PsycheFlow bridge — persisted host state <-> core state + bridge runtime.
 *
 * The core's sanitizeState already migrates legacy v2/v3 records (irritation ->
 * friction, sleepinessAt -> sleepAt, missing drift/slow -> defaults). That is the
 * ONLY migration path; no parallel translation layer is kept here.
 */
import {
  sanitizeState, initialState, coreConfigFor,
  type CoreState, type CoreConfig,
} from '../core/index.js';
import type { BridgeRuntimeState, HabituationRecord } from './types.js';

/** Fresh bridge runtime: no phase history, no repetition history. */
export function emptyBridgeRuntime(): BridgeRuntimeState {
  return { version: 1, phaseOffset: 0, habituation: {} };
}

/** Sanitize a stored bridge runtime; total, never throws. */
export function sanitizeBridgeRuntime(raw: unknown): BridgeRuntimeState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyBridgeRuntime();
  const r = raw as Record<string, unknown>;
  const phase = Number(r.phaseOffset);
  const habituation: Record<string, HabituationRecord> = {};
  if (r.habituation && typeof r.habituation === 'object' && !Array.isArray(r.habituation)) {
    for (const [key, value] of Object.entries(r.habituation as Record<string, unknown>)) {
      if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const v = value as Record<string, unknown>;
      const at = Number(v.at);
      const count = Number(v.count);
      if (Number.isFinite(at) && Number.isFinite(count) && count > 0) {
        habituation[key] = { at, count };
      }
    }
  }
  return {
    version: 1,
    phaseOffset: Number.isFinite(phase) ? Math.max(-12, Math.min(12, phase)) : 0,
    habituation,
  };
}

/** Migrate/sanitize any stored core shape into a complete CoreState. */
export function toCoreState(raw: unknown, cfg?: CoreConfig, now = Date.now()): CoreState {
  return sanitizeState(raw, cfg ?? coreConfigFor(undefined), now);
}

/** Fresh core state for a new agent. */
export function initialCoreState(cfg: CoreConfig, now = Date.now()): CoreState {
  return initialState(cfg, now);
}
