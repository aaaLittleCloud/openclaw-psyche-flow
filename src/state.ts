/**
 * PsycheFlow 1.0 — agent state factory + shape sanitization.
 *
 * The persisted shape is version 2: dynamic model state lives in `core`, idempotency in `recentRuns`,
 * and per-agent config in `overrides`. Version-1 records have no `core` and are treated as fresh agents.
 * Never throws, never mutates input.
 */
import crypto from 'node:crypto';
import { sanitizeInlineText } from './utils.js';
import { sanitizeCore, initialCore } from './model/step.js';
import { sanitizeDynamics } from './model/emotions.js';
import { sanitizeSleepinessCfg } from './model/sleepiness.js';
import { sanitizeIrritationCfg } from './model/irritation.js';
import { sanitizeScheduleItems, isValidTimezone } from './schedule.js';
import { sanitizeEvents } from './events.js';
import type { ResolvedConfig } from './config.js';
import type { AgentState, AgentOverrides, ActiveEffect } from './types.js';

/** Capped FIFO for persisted run-id dedup. */
export const MAX_RECENT_RUNS = 256;

/** Fresh state for a new agent: neutral logits, zero pressure, template's initial sleepiness. */
export function defaultAgentState(agentId: unknown, config?: ResolvedConfig | null): AgentState {
  const initialSleepiness = config ? config.initialSleepiness : 0;
  return {
    version: 2,
    agentId: String(agentId ?? ''),
    core: initialCore(undefined, initialSleepiness),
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
  if (r.dynamics !== undefined) o.dynamics = sanitizeDynamics(r.dynamics);
  if (r.sleepinessCfg !== undefined) o.sleepinessCfg = sanitizeSleepinessCfg(r.sleepinessCfg);
  if (r.irritationCfg !== undefined) o.irritationCfg = sanitizeIrritationCfg(r.irritationCfg);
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

/** Sanitize any stored value into a complete v2 AgentState; records without a core start fresh. */
export function sanitizeAgentState(raw: unknown): AgentState {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  const now = Date.now();
  const fallback = defaultAgentState(r.agentId ?? '');
  // Only version-2 records carry the 1.0 core; anything else is hydrated as a new agent.
  const coreRaw = r.version === 2 && r.core ? r.core : undefined;
  const core = sanitizeCore(coreRaw, fallback.core.logits);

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
    version: 2,
    agentId: typeof r.agentId === 'string' ? r.agentId : fallback.agentId,
    core,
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
  const fresh = initialCore(undefined, config.initialSleepiness);
  return {
    ...state,
    core: emotionOnly
      ? { ...state.core, logits: fresh.logits, updatedAt: Date.now() }
      : fresh,
  };
}
