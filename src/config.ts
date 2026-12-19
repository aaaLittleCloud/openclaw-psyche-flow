/**
 * Host config resolution.
 *
 * ALL model parameters now live in one CoreConfig produced by the scientific
 * core. The host keeps only its own concerns (whitelist, timezone, schedule,
 * events, rendering switches, idempotency). Legacy stored field names
 * (persona/affectCfg/sleepinessCfg/irritationCfg) are RENAMED at this boundary
 * into the core names (personality/affect/sleep/friction); no old mathematics is
 * retained anywhere. Every value is sanitized by the core's own sanitizers.
 */
import {
  coreConfigFor, mergeCoreConfig,
  type CoreConfig,
} from './core/index.js';
import {
  sanitizeScheduleItems, isValidTimezone, type ScheduleItem,
} from './schedule.js';
import { sanitizeEvents, ensureEventIds, type RandomEvent } from './events.js';
import { deepFreeze, num } from './utils.js';

export const MAX_WHITELIST = 10;

export type InjectionMode = 'lean' | 'standard' | 'max';
export const INJECTION_LIMITS: Readonly<Record<InjectionMode, number>> = Object.freeze({
  lean: 1200, standard: 2400, max: 6000,
});

export function parseInjectionMode(v: unknown): InjectionMode {
  return v === 'lean' || v === 'standard' || v === 'max' ? v : 'standard';
}

function systemTimezone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

export const DEFAULTS = deepFreeze({
  allSessions: false,
  voiceOutput: false,
  stickersOutput: false,
  whitelist: [] as string[],
  injectionMode: 'standard' as InjectionMode,
  refreshMinutes: 5,
  initialSleepiness: 0,
  randomEventsEnabled: true,
  randomEvents: [
    {
      id: 'good-sleep', name: 'Slept well', text: 'Slept well last night and feel refreshed today.',
      cron: '0 7 * * *', probability: 0.6, cooldownDays: 1, durationMinutes: 1440,
      exclusiveGroup: '', emotionDelta: { joy: 0.15, sadness: -0.15 }, sleepinessDelta: -25,
    },
    {
      id: 'nightmare', name: 'Had a nightmare', text: 'Had a nightmare last night and feel unsettled.',
      cron: '0 3 * * *', probability: 0.4, cooldownDays: 2, durationMinutes: 1440,
      exclusiveGroup: '', emotionDelta: { fear: 0.2, sadness: 0.1 }, sleepinessDelta: 5,
    },
    {
      id: 'small-joy', name: 'A small joy', text: 'Something pleasant happened today.',
      cron: '0 12 * * *', probability: 0.5, cooldownDays: 1, durationMinutes: 1440,
      exclusiveGroup: '', emotionDelta: { joy: 0.2, sadness: -0.2 }, sleepinessDelta: 0,
    },
  ] as RandomEvent[],
  scheduleItems: [] as ScheduleItem[],
});

export interface ResolvedConfig {
  allSessions: boolean;
  voiceOutput: boolean;
  stickersOutput: boolean;
  whitelist: string[];
  timezone: string;
  injectionMode: InjectionMode;
  refreshMinutes: number;
  initialSleepiness: number;
  scheduleItems: ScheduleItem[];
  randomEventsEnabled: boolean;
  randomEvents: RandomEvent[];
  /** The ONE scientific configuration object; no parallel model fields. */
  core: CoreConfig;
}

/** Rename legacy host field names into the core's names at the boundary. */
function coreInput(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    personality: raw.personality ?? raw.persona,
    dynamics: raw.dynamics,
    affect: raw.affect ?? raw.affectCfg,
    sleep: raw.sleep ?? raw.sleepinessCfg,
    friction: raw.friction ?? raw.irritationCfg,
  };
}

export function resolveConfig(raw: unknown): ResolvedConfig {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  const base = coreConfigFor(r.personality ?? r.persona);
  const core = mergeCoreConfig(base, coreInput(r));
  const whitelist = Array.isArray(r.whitelist)
    ? [...new Set(r.whitelist
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item !== ''))].slice(0, MAX_WHITELIST)
    : [];
  const randomEvents: RandomEvent[] = Array.isArray(r.randomEvents)
    ? sanitizeEvents(ensureEventIds(r.randomEvents))
    : sanitizeEvents(DEFAULTS.randomEvents);
  return {
    allSessions: typeof r.allSessions === 'boolean' ? r.allSessions : DEFAULTS.allSessions,
    voiceOutput: typeof r.voiceOutput === 'boolean' ? r.voiceOutput : DEFAULTS.voiceOutput,
    stickersOutput: typeof r.stickersOutput === 'boolean' ? r.stickersOutput : DEFAULTS.stickersOutput,
    whitelist,
    timezone: isValidTimezone(r.timezone) ? String(r.timezone).trim() : systemTimezone(),
    injectionMode: parseInjectionMode(r.injectionMode),
    refreshMinutes: Math.round(num(r.refreshMinutes, DEFAULTS.refreshMinutes, 1, 60)),
    initialSleepiness: Math.round(num(r.initialSleepiness, DEFAULTS.initialSleepiness, 0, 100)),
    scheduleItems: sanitizeScheduleItems(r.scheduleItems),
    randomEventsEnabled: typeof r.randomEventsEnabled === 'boolean' ? r.randomEventsEnabled : DEFAULTS.randomEventsEnabled,
    randomEvents,
    core,
  };
}

/**
 * Merge per-agent overrides over global config → effective config for one agent.
 * Only keys the agent ACTUALLY set are merged. Spreading global.core into the
 * override (an earlier bug) re-applied the old derived model fields on top of
 * a newly chosen personality, so Big Five changed but dynamics/affect stayed put.
 */
export function resolveForAgent(global: ResolvedConfig, overrides: unknown): ResolvedConfig {
  const o = (overrides && typeof overrides === 'object' && !Array.isArray(overrides))
    ? overrides as Record<string, unknown> : {};
  const mapped = coreInput(o);
  const sourceKeys: Record<string, readonly string[]> = {
    personality: ['personality', 'persona'],
    dynamics: ['dynamics'],
    affect: ['affect', 'affectCfg'],
    sleep: ['sleep', 'sleepinessCfg'],
    friction: ['friction', 'irritationCfg'],
  };
  const corePatch: Record<string, unknown> = {};
  for (const [target, keys] of Object.entries(sourceKeys)) {
    if (keys.some((k) => o[k] !== undefined)) corePatch[target] = mapped[target];
  }
  const touched = Object.keys(corePatch).length > 0;
  const core = touched ? mergeCoreConfig(global.core, corePatch) : global.core;
  return {
    ...global,
    core,
    timezone: typeof o.timezone === 'string' && isValidTimezone(o.timezone) ? o.timezone : global.timezone,
    refreshMinutes: o.refreshMinutes !== undefined ? Math.round(num(o.refreshMinutes, global.refreshMinutes, 1, 60)) : global.refreshMinutes,
    randomEventsEnabled: typeof o.randomEventsEnabled === 'boolean' ? o.randomEventsEnabled : global.randomEventsEnabled,
    randomEvents: Array.isArray(o.randomEvents) ? sanitizeEvents(ensureEventIds(o.randomEvents)) : global.randomEvents,
    voiceOutput: typeof o.voiceOutput === 'boolean' ? o.voiceOutput : global.voiceOutput,
    stickersOutput: typeof o.stickersOutput === 'boolean' ? o.stickersOutput : global.stickersOutput,
    // Global-only fields stay global regardless of overrides.
    allSessions: global.allSessions,
    whitelist: global.whitelist,
    injectionMode: global.injectionMode,
    initialSleepiness: global.initialSleepiness,
    scheduleItems: global.scheduleItems,
  };
}

