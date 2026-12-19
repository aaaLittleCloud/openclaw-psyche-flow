/**
 * PsycheFlow 4.0 — agent state factory + shape sanitization.
 *
 * The persisted shape is version 4: `core` is the scientific CoreState and
 * `bridge` holds the adapter runtime (phase + habituation). Legacy v2/v3 records
 * are migrated by the CORE's sanitizeState (irritation->friction, sleepinessAt->
 * sleepAt, drift/slow defaults) — there is exactly ONE migration path. Never
 * throws, never mutates input.
 */
import crypto from 'node:crypto';
import { sanitizeInlineText } from './utils.js';
import {
  toCoreState, initialCoreState, sanitizeBridgeRuntime, emptyBridgeRuntime,
} from './bridge/index.js';
import { coreConfigFor } from './core/index.js';
import { sanitizeScheduleItems, isValidTimezone } from './schedule.js';
import { sanitizeEvents } from './events.js';
import type { ResolvedConfig } from './config.js';
import type { AgentState, AgentOverrides, ActiveEffect } from './types.js';

/** Capped FIFO for persisted run-id dedup. */
export const MAX_RECENT_RUNS = 256;

/** Fresh state for a new agent: neutral core, empty bridge runtime, empty bookkeeping. */
export function defaultAgentState(agentId: unknown, config?: ResolvedConfig | null): AgentState {
  const cfg = config?.core ?? coreConfigFor(undefined);
  const core = initialCoreState(cfg, Date.now());
  if (config && config.initialSleepiness > 0) {
    core.S = Math.max(core.S, Math.min(100, config.initialSleepiness));
  }
  return {
    version: 4,
    agentId: String(agentId ?? ''),
    core,
    bridge: emptyBridgeRuntime(),
    recentRuns: [],
    activeEffects: [],
    eventLastHit: {},
    eventLastMinute: {},
    scheduleItems: [],
    overrides: {},
  };
}

function sanitizeOverrides(raw: unknown): AgentOverrides {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  const o: AgentOverrides = {};
  // Model overrides are validated by the core at resolve time; keep only plain shapes here.
  for (const key of ['personality', 'dynamics', 'affect', 'sleep', 'friction'] as const) {
    if (r[key] !== undefined && r[key] !== null && typeof r[key] === 'object' && !Array.isArray(r[key])) {
      (o as Record<string, unknown>)[key] = r[key];
    } else if (key === 'personality' && typeof r[key] === 'string') {
      o.personality = r[key];
    }
  }
  if (r.timezone !== undefined && isValidTimezone(r.timezone)) o.timezone = String(r.timezone).trim();
  if (r.refreshMinutes !== undefined && Number.isFinite(Number(r.refreshMinutes))) {
    o.refreshMinutes = Math.round(Math.max(1, Math.min(60, Number(r.refreshMinutes))));
  }
  if (r.randomEvents !== undefined) o.randomEvents = sanitizeEvents(r.randomEvents);
  if (typeof r.randomEventsEnabled === 'boolean') o.randomEventsEnabled = r.randomEventsEnabled;
  if (typeof r.voiceOutput === 'boolean') o.voiceOutput = r.voiceOutput;
  if (typeof r.stickersOutput === 'boolean') o.stickersOutput = r.stickersOutput;
  return o;
}

function sanitizeNumberMap(raw: unknown, cap: number): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= cap) break;
    const key = k.trim();
    if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const n = Number(v);
    if (Number.isFinite(n)) out[key] = n;
  }
  return out;
}

/** Sanitize any stored value into a complete v4 AgentState; older cores migrate. */
export function sanitizeAgentState(raw: unknown): AgentState {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  const now = Date.now();
  const cfg = coreConfigFor(undefined);
  const core = toCoreState(r.core, cfg, now);
  const bridge = sanitizeBridgeRuntime(r.bridge ?? (r as Record<string, unknown>).psycheBridge);

  const effects: ActiveEffect[] = [];
  if (Array.isArray(r.activeEffects)) {
    for (const e of r.activeEffects as Array<Record<string, unknown>>) {
      if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
      if (effects.length >= 100) break;
      effects.push({
        eventId: typeof e.eventId === 'string' ? e.eventId : (typeof e.id === 'string' ? e.id : ''),
        id: typeof e.id === 'string' ? e.id : crypto.randomUUID(),
        name: sanitizeInlineText(e.name, 50),
        text: sanitizeInlineText(e.text, 200),
        endsAt: Number.isFinite(Number(e.endsAt)) ? Number(e.endsAt) : now,
      });
    }
  }

  const recentRuns: string[] = [];
  if (Array.isArray(r.recentRuns)) {
    for (const v of r.recentRuns) {
      if (typeof v === 'string' && v && !recentRuns.includes(v)) recentRuns.push(v);
      if (recentRuns.length >= MAX_RECENT_RUNS) break;
    }
  }

  return {
    version: 4,
    agentId: typeof r.agentId === 'string' ? r.agentId : '',
    core,
    bridge,
    recentRuns,
    activeEffects: effects,
    eventLastHit: sanitizeNumberMap(r.eventLastHit, 200),
    eventLastMinute: sanitizeNumberMap(r.eventLastMinute, 200),
    scheduleItems: sanitizeScheduleItems(r.scheduleItems),
    overrides: sanitizeOverrides(r.overrides),
  };
}

/** Check whether a runId was already handled; does not mutate. */
export function hasRun(state: AgentState, runId: unknown): boolean {
  return typeof runId === 'string' && runId !== '' && state.recentRuns.includes(runId);
}

/** Record a runId, bounded FIFO. Returns a new state. */
export function markRun(state: AgentState, runId: unknown): AgentState {
  if (typeof runId !== 'string' || runId === '' || hasRun(state, runId)) return state;
  const recentRuns = [...state.recentRuns, runId];
  while (recentRuns.length > MAX_RECENT_RUNS) recentRuns.shift();
  return { ...state, recentRuns };
}

/** Reset the dynamic core (used by psyche_state_reset). */
export function resetCore(state: AgentState, config: ResolvedConfig, emotionOnly: boolean): AgentState {
  const fresh = initialCoreState(config.core, Date.now());
  if (config.initialSleepiness > 0) fresh.S = Math.max(fresh.S, Math.min(100, config.initialSleepiness));
  if (emotionOnly) {
    return {
      ...state,
      core: { ...state.core, logits: fresh.logits, slow: fresh.slow, drift: 0, affectAt: Date.now() },
    };
  }
  return { ...state, core: fresh };
}
