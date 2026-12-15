/**
 * openclaw-psyche-flow — template + global master schedule persistence.
 *
 * The global template is "the initial value for all agents", and reset (psyche_state_reset)
 * restores to it too. Template fields editable by tools (timezone/budgetChars/refreshMinutes/
 * emotions/sleepinessCfg/initialSleepiness/randomEventsEnabled/randomEvents) must
 * survive restarts, so they are persisted in a separate openKeyedStoreV2 namespace.
 *
 * The global master schedule (scheduleItems) is persisted in its OWN namespace/key, separate from
 * the template: a global-schedule write must not rewrite the whole template (budgetChars/emotions/
 * ...), so the two can be edited independently. The whitelist / allSessions (admin switches) remain
 * user-managed in openclaw.json and always come from api.pluginConfig — they are not persisted here.
 */
import { resolveConfig, type ResolvedConfig } from './config.js';
import type { EmotionConfig } from './emotions.js';
import type { SleepinessCfg } from './energy.js';
import type { RandomEvent } from './types.js';
import { sanitizeScheduleItems, type ScheduleItem } from './schedule.js';
import type { KeyedStoreBackend } from './state-store.js';

/** Persisted template (tool-editable fields that must survive restarts). voiceOutput is an agent-level switch, not a template field; scheduleItems lives in its own store. */
export interface TemplateState {
  version: 1;
  timezone: string;
  budgetChars: number;
  refreshMinutes: number;
  emotions: EmotionConfig;
  sleepinessCfg: SleepinessCfg;
  initialSleepiness: number;
  randomEventsEnabled: boolean;
  randomEvents: RandomEvent[];
}

/** Persistable template field keys (tool-editable fields that must survive restarts). */
export const TEMPLATE_FIELD_KEYS = [
  'timezone', 'budgetChars', 'refreshMinutes', 'emotions', 'sleepinessCfg',
  'initialSleepiness', 'randomEventsEnabled', 'randomEvents',
] as const;

/** Extract the persistable template fields from ResolvedConfig (excluding whitelist/allSessions/voiceOutput, admin switches, and scheduleItems). */
export function templateFromConfig(cfg: ResolvedConfig): TemplateState {
  return {
    version: 1,
    timezone: cfg.timezone,
    budgetChars: cfg.budgetChars,
    refreshMinutes: cfg.refreshMinutes,
    emotions: cfg.emotions,
    sleepinessCfg: cfg.sleepinessCfg,
    initialSleepiness: cfg.initialSleepiness,
    randomEventsEnabled: cfg.randomEventsEnabled,
    randomEvents: cfg.randomEvents,
  };
}

/** Persisted global master schedule (shared across all agents), persisted separately from the template. */
export interface ScheduleState {
  version: 1;
  items: ScheduleItem[];
}

/** Extract the persistable global master schedule from ResolvedConfig. */
export function scheduleFromConfig(cfg: ResolvedConfig): ScheduleState {
  return { version: 1, items: cfg.scheduleItems };
}

/** Sanitize a persisted global schedule: non-object → null; items are validated (invalid dropped, ≤200). */
export function sanitizeScheduleState(raw: unknown): ScheduleState | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { version: 1, items: sanitizeScheduleItems((raw as Record<string, unknown>).items) };
  }
  return null;
}

/** Sanitize a persisted template on read: invalid/missing fields fall back to defaults (via resolveConfig), then extract; non-object → null. */
export function sanitizeTemplateState(raw: unknown): TemplateState | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return templateFromConfig(resolveConfig(raw));
  }
  return null;
}

/** Template persistence wrapper (key is always config:template, never throws). */
export class TemplateStore {
  private readonly key: string;
  private readonly onWarn: (message: string) => void;

  constructor(
    private readonly backend: KeyedStoreBackend<TemplateState>,
    key = 'config:template',
    onWarn?: (message: string) => void,
  ) {
    this.key = key;
    this.onWarn = onWarn ?? ((message) => console.warn(`psyche-flow: ${message}`));
  }

  async load(): Promise<TemplateState | null> {
    try {
      const raw = await this.backend.lookup(this.key);
      return sanitizeTemplateState(raw);
    } catch (error) {
      this.onWarn(`template load failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  async save(template: TemplateState): Promise<void> {
    try {
      await this.backend.register(this.key, template);
    } catch (error) {
      this.onWarn(`template persist failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Global master schedule persistence wrapper (key is always config:schedule, never throws). */
export class ScheduleStore {
  private readonly key: string;
  private readonly onWarn: (message: string) => void;

  constructor(
    private readonly backend: KeyedStoreBackend<ScheduleState>,
    key = 'config:schedule',
    onWarn?: (message: string) => void,
  ) {
    this.key = key;
    this.onWarn = onWarn ?? ((message) => console.warn(`psyche-flow: ${message}`));
  }

  async load(): Promise<ScheduleState | null> {
    try {
      const raw = await this.backend.lookup(this.key);
      return sanitizeScheduleState(raw);
    } catch (error) {
      this.onWarn(`schedule load failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  async save(schedule: ScheduleState): Promise<void> {
    try {
      await this.backend.register(this.key, schedule);
    } catch (error) {
      this.onWarn(`schedule persist failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
