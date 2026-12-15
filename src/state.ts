/**
 * openclaw-psyche-flow — agent state: default factory + shape sanitization + config fallback resolution.
 *
 * Persona, memory and episodic data are handled by OpenClaw's SOUL.md / memory-core, not here.
 *
 * "Config-override" fields (sleepinessCfg / timezone / budgetChars / refreshMinutes / emotionUpdate /
 * emotionCategories / randomEvents / randomEventsEnabled / voiceOutput) default to
 * not persisted (unset); they are only written after an agent explicitly overrides them via
 * config_set scope=agent, and on read resolveAgentState(state, config) falls back to global values.
 * The sanitize functions never throw and never mutate their input.
 */
import crypto from 'node:crypto';
import { clamp, num, sanitizeInlineText } from './utils.js';
import {
  DEFAULT_EMOTIONS, normalizeEmotions, sanitizeEmotionConfig, EMOTION_IDS,
  type EmotionUpdateCfg, type EmotionCategory,
} from './emotions.js';
import { sanitizeSleepinessCfg, sanitizeSleepinessRate, type SleepinessCfg } from './energy.js';
import { sanitizeScheduleItems, isValidTimezone } from './schedule.js';
import { sanitizeEvents } from './events.js';
import type { ResolvedConfig } from './config.js';
import type { AgentState, RandomEvent, ActiveEffect, MoodHistoryEntry, PendingExchange } from './types.js';

/** Initial sleepiness (0 = fully awake; subsequent drift is model-defined via state.sleepinessRate). */
const DEFAULT_SLEEPINESS = 0;

/** Initial sleepiness rate (per hour, negative = recover); the model sets it at each emotion update. */
const DEFAULT_SLEEPINESS_RATE = 0;

/** Agent-level emotion-update parameter defaults (used as sanitize fallback; aligned with global emotions defaults). */
const DEFAULT_EMOTION_UPDATE: EmotionUpdateCfg = {
  updateEnabled: true,
  debounceMinutes: 2,
  timeoutMs: 8000,
  minConfidence: 50,
  minTurns: 3,
};

/**
 * Default agent-state factory (updatedAt/sleepinessAt share the same instant; emotions = fully calm,
 * no non-zero baseline). Contains only runtime fields; "config-override" fields are always unset and
 * fall back to global config on read. When config is given, a new agent inherits its template's
 * initial sleepiness (initialSleepiness) only — the emotion distribution always starts fully calm
 * (calm = 1, every other emotion 0) and the sleepiness rate starts at 0 (steady); the agent's own
 * schedule (scheduleItems) starts empty. Sleepiness recovery is model-driven, not a built-in type table.
 */
export function defaultAgentState(agentId: unknown, config?: ResolvedConfig | null): AgentState {
  const now = Date.now();
  const cfg = config ?? null;
  return {
    version: 1,
    agentId: String(agentId ?? ''),
    updatedAt: now,
    resetEpoch: 0,
    sleepiness: cfg ? cfg.initialSleepiness : DEFAULT_SLEEPINESS,
    sleepinessAt: now,
    sleepinessRate: DEFAULT_SLEEPINESS_RATE,
    emotionGrowth: {},
    emotions: DEFAULT_EMOTIONS(),
    lastMoodUpdate: { at: 0, reason: '' },
    moodHistory: [],
    pendingExchange: [],
    activeEffects: [],
    eventLastHit: {},
    eventLastMinute: {},
    scheduleItems: [],
  };
}

/** Sanitize the model-defined per-hour emotion growth map: keep only the 8 emotion keys, clamp 0..1, drop calm (no growth param). */
export function sanitizeGrowth(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (k === 'calm') continue;
      const n = Number(v);
      if (EMOTION_IDS.includes(k as (typeof EMOTION_IDS)[number]) && Number.isFinite(n)) out[k] = clamp(n, 0, 1);
    }
  }
  return out;
}

/** Sanitize agent-level emotion-update params (invalid values fall back to the template). */
function sanitizeEmotionUpdateCfg(raw: unknown, fallback: EmotionUpdateCfg): EmotionUpdateCfg {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  return {
    updateEnabled: typeof r.updateEnabled === 'boolean' ? r.updateEnabled : fallback.updateEnabled,
    debounceMinutes: num(r.debounceMinutes, fallback.debounceMinutes, 0.05, 1440),
    timeoutMs: Math.round(num(r.timeoutMs, fallback.timeoutMs, 1000, 60000)),
    minConfidence: num(r.minConfidence, fallback.minConfidence, 0, 100),
    minTurns: Math.round(num(r.minTurns, fallback.minTurns, 1, 50)),
  };
}

/**
 * Sanitize agent state: fill missing structure with defaults, clamp invalid values; never throws,
 * never mutates input. "Config-override" fields are kept and sanitized only when explicitly present
 * on the original object, otherwise unset (fall back to global). Trimmed for the OpenClaw version:
 * persona / memories / episodic / episodes / dayDraft etc. are never retained.
 */
export function sanitizeAgentState(raw: unknown): AgentState {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  const now = Date.now();
  const fallback = defaultAgentState(r.agentId ?? '');

  const sleepiness = Number.isFinite(Number(r.sleepiness))
    ? clamp(Number(r.sleepiness), 0, 100)
    : fallback.sleepiness;
  const sleepinessAt = Number.isFinite(r.sleepinessAt) ? Number(r.sleepinessAt) : now;
  const sleepinessRate = sanitizeSleepinessRate(r.sleepinessRate);
  const emotionGrowth = sanitizeGrowth(r.emotionGrowth);

  // "Config-override" fields: keep and sanitize only when explicitly present; otherwise unset (fall back to global).
  const sleepinessCfg: SleepinessCfg | undefined =
    r.sleepinessCfg !== undefined ? sanitizeSleepinessCfg(r.sleepinessCfg) : undefined;
  const timezone = r.timezone !== undefined && isValidTimezone(r.timezone)
    ? String(r.timezone).trim()
    : undefined;
  const budgetChars = r.budgetChars !== undefined && Number.isFinite(Number(r.budgetChars))
    ? Math.round(clamp(Number(r.budgetChars), 200, 4000))
    : undefined;
  const refreshMinutes = r.refreshMinutes !== undefined && Number.isFinite(Number(r.refreshMinutes))
    ? Math.round(clamp(Number(r.refreshMinutes), 1, 60))
    : undefined;
  const emotionUpdate = r.emotionUpdate !== undefined
    ? sanitizeEmotionUpdateCfg(r.emotionUpdate, DEFAULT_EMOTION_UPDATE)
    : undefined;
  const emotionCategories = r.emotionCategories !== undefined
    ? sanitizeEmotionConfig({ categories: r.emotionCategories }).categories
    : undefined;
  const randomEvents = r.randomEvents !== undefined ? sanitizeEvents(r.randomEvents) : undefined;
  const randomEventsEnabled = typeof r.randomEventsEnabled === 'boolean' ? r.randomEventsEnabled : undefined;
  const voiceOutput = typeof r.voiceOutput === 'boolean' ? r.voiceOutput : undefined;

  const activeEffects: ActiveEffect[] = [];
  if (Array.isArray(r.activeEffects)) {
    for (const e of r.activeEffects as Array<Record<string, unknown>>) {
      if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
      if (activeEffects.length >= 100) break;
      activeEffects.push({
        eventId: typeof e.eventId === 'string' ? e.eventId : typeof e.id === 'string' ? e.id : '',
        id: typeof e.id === 'string' ? e.id : crypto.randomUUID(),
        name: sanitizeInlineText(e.name, 50),
        text: sanitizeInlineText(e.text, 200),
        endsAt: Number.isFinite(e.endsAt) ? Number(e.endsAt) : now,
      });
    }
  }

  const eventLastHit: Record<string, number> = {};
  if (r.eventLastHit && typeof r.eventLastHit === 'object' && !Array.isArray(r.eventLastHit)) {
    for (const [k, v] of Object.entries(r.eventLastHit as Record<string, unknown>)) {
      if (Object.keys(eventLastHit).length >= 200) break;
      const n = Number(v);
      if (typeof k === 'string' && k.trim() && Number.isFinite(n)) eventLastHit[k.trim()] = n;
    }
  }

  const eventLastMinute: Record<string, number> = {};
  if (r.eventLastMinute && typeof r.eventLastMinute === 'object' && !Array.isArray(r.eventLastMinute)) {
    for (const [k, v] of Object.entries(r.eventLastMinute as Record<string, unknown>)) {
      if (Object.keys(eventLastMinute).length >= 200) break;
      const n = Number(v);
      if (typeof k === 'string' && k.trim() && Number.isFinite(n)) {
        eventLastMinute[k.trim()] = n;
      }
    }
  }

  const moodHistory: MoodHistoryEntry[] = [];
  if (Array.isArray(r.moodHistory)) {
    for (const item of r.moodHistory as Array<Record<string, unknown>>) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const at = Number(item.at);
      if (!Number.isFinite(at) || at <= 0) continue;
      const reason = typeof item.reason === 'string' ? item.reason.trim().slice(0, 200) : '';
      moodHistory.push({ at, reason });
    }
  }
  moodHistory.sort((a, b) => b.at - a.at);

  const pendingExchange: PendingExchange[] = [];
  if (Array.isArray(r.pendingExchange)) {
    for (const item of r.pendingExchange as Array<Record<string, unknown>>) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const at = Number(item.at);
      if (!Number.isFinite(at) || at <= 0) continue;
      const text = typeof item.text === 'string' ? item.text.trim().slice(0, 2000) : '';
      if (text === '') continue;
      pendingExchange.push({ at, text });
    }
  }
  pendingExchange.sort((a, b) => a.at - b.at);

  const out: AgentState = {
    version: 1,
    agentId: typeof r.agentId === 'string' ? r.agentId : fallback.agentId,
    updatedAt: Number.isFinite(r.updatedAt) ? Number(r.updatedAt) : now,
    resetEpoch: Number.isInteger(r.resetEpoch) && Number(r.resetEpoch) >= 0 ? Number(r.resetEpoch) : 0,
    sleepiness,
    sleepinessAt,
    sleepinessRate,
    emotionGrowth,
    emotions: normalizeEmotions(r.emotions),
    lastMoodUpdate: {
      at: (r.lastMoodUpdate && typeof r.lastMoodUpdate === 'object' && !Array.isArray(r.lastMoodUpdate)
        && Number.isFinite((r.lastMoodUpdate as Record<string, unknown>).at) && Number((r.lastMoodUpdate as Record<string, unknown>).at) > 0)
        ? Number((r.lastMoodUpdate as Record<string, unknown>).at)
        : 0,
      reason: (r.lastMoodUpdate && typeof r.lastMoodUpdate === 'object' && !Array.isArray(r.lastMoodUpdate)
        && typeof (r.lastMoodUpdate as Record<string, unknown>).reason === 'string')
        ? String((r.lastMoodUpdate as Record<string, unknown>).reason).trim().slice(0, 200)
        : '',
    },
    moodHistory: moodHistory.slice(0, 10),
    pendingExchange: pendingExchange.slice(-50),
    activeEffects,
    eventLastHit,
    eventLastMinute,
    scheduleItems: sanitizeScheduleItems(r.scheduleItems),
  };

  // Mount only when the field is explicitly present (unset fields are not persisted).
  if (sleepinessCfg !== undefined) out.sleepinessCfg = sleepinessCfg;
  if (timezone !== undefined) out.timezone = timezone;
  if (budgetChars !== undefined) out.budgetChars = budgetChars;
  if (refreshMinutes !== undefined) out.refreshMinutes = refreshMinutes;
  if (emotionUpdate !== undefined) out.emotionUpdate = emotionUpdate;
  if (emotionCategories !== undefined) out.emotionCategories = emotionCategories;
  if (randomEvents !== undefined) out.randomEvents = randomEvents;
  if (randomEventsEnabled !== undefined) out.randomEventsEnabled = randomEventsEnabled;
  if (voiceOutput !== undefined) out.voiceOutput = voiceOutput;

  return out;
}

/** Full agent-state shape after resolveAgentState: config-override fields are always present (already fallen back to global). */
export interface ResolvedAgentState extends AgentState {
  sleepinessCfg: SleepinessCfg;
  timezone: string;
  budgetChars: number;
  refreshMinutes: number;
  emotionUpdate: EmotionUpdateCfg;
  emotionCategories: EmotionCategory[];
  randomEvents: RandomEvent[];
  randomEventsEnabled: boolean;
  voiceOutput: boolean;
}

/**
 * Resolve agent state into the "full read shape": config-override fields fall back to global config
 * when not explicitly overridden (unset). Returns a shallow copy (...state) + resolved fields, does
 * not mutate input; read/advance only — never write the fallback values back to agent state (that
 * would break unset isolation and freeze fallback values as explicit overrides).
 */
export function resolveAgentState(state: AgentState, config: ResolvedConfig): ResolvedAgentState {
  return {
    ...state,
    sleepinessCfg: state.sleepinessCfg ?? config.sleepinessCfg,
    timezone: state.timezone ?? config.timezone,
    budgetChars: state.budgetChars ?? config.budgetChars,
    refreshMinutes: state.refreshMinutes ?? config.refreshMinutes,
    emotionUpdate: state.emotionUpdate ?? {
      updateEnabled: config.emotions.updateEnabled,
      debounceMinutes: config.emotions.debounceMinutes,
      timeoutMs: config.emotions.timeoutMs,
      minConfidence: config.emotions.minConfidence,
      minTurns: config.emotions.minTurns,
    },
    emotionCategories: state.emotionCategories ?? config.emotions.categories,
    randomEvents: state.randomEvents ?? config.randomEvents,
    randomEventsEnabled: state.randomEventsEnabled ?? config.randomEventsEnabled,
    voiceOutput: state.voiceOutput ?? config.voiceOutput,
  };
}
