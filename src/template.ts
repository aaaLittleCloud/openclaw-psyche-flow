/**
 * PsycheFlow 1.0 — global config + master schedule persistence.
 *
 * The template is "the shared default for new agents", persisted in its own namespace so tool edits survive
 * restarts. Config has one source: admin-set openclaw.json fields win over the persisted template, and the
 * effective merged value is what config_query reports — no silent discarding. The master schedule lives in
 * its own namespace so a global schedule write never rewrites the rest of the template.
 */
import { resolveConfig, type ResolvedConfig } from './config.js';
import { sanitizeScheduleItems, type ScheduleItem } from './schedule.js';
import type { KeyedStoreBackend } from './state-store.js';
import { noopLog, type Logger } from './log.js';

/** Persistable global config subset (tool-editable fields that survive restarts). */
export type TemplateState = Record<string, unknown>;

/** Fields persisted in the global template. Admin switches (whitelist/allSessions/injectionMode) stay in openclaw.json. */
export const TEMPLATE_FIELD_KEYS = [
  'persona', 'timezone', 'refreshMinutes', 'dynamics', 'sleepinessCfg', 'irritationCfg',
  'initialSleepiness', 'randomEventsEnabled', 'randomEvents', 'voiceOutput', 'stickersOutput',
] as const;

/** Extract the persistable fields from ResolvedConfig. */
export function templateFromConfig(cfg: ResolvedConfig): TemplateState {
  return {
    version: 2,
    persona: cfg.persona,
    timezone: cfg.timezone,
    refreshMinutes: cfg.refreshMinutes,
    dynamics: cfg.dynamics,
    sleepinessCfg: cfg.sleepinessCfg,
    irritationCfg: cfg.irritationCfg,
    initialSleepiness: cfg.initialSleepiness,
    randomEventsEnabled: cfg.randomEventsEnabled,
    randomEvents: cfg.randomEvents,
    voiceOutput: cfg.voiceOutput,
    stickersOutput: cfg.stickersOutput,
  };
}

/** Persisted global master schedule. */
export interface ScheduleState { version: 2; items: ScheduleItem[]; }

export function scheduleFromConfig(cfg: ResolvedConfig): ScheduleState {
  return { version: 2, items: cfg.scheduleItems };
}

export function sanitizeScheduleState(raw: unknown): ScheduleState | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { version: 2, items: sanitizeScheduleItems((raw as Record<string, unknown>).items) };
  }
  return null;
}

/** Sanitize a persisted template by running it through the one config resolver. */
export function sanitizeTemplateState(raw: unknown): TemplateState | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return templateFromConfig(resolveConfig(raw));
  }
  return null;
}

/** Merge admin config, a persisted template and a persisted schedule into one raw config source. */
export function mergeTemplateConfig(
  pluginRaw: Record<string, unknown>,
  persisted: TemplateState | null,
  persistedSchedule: ScheduleState | null,
): Record<string, unknown> {
  // An admin-set persona replaces the whole temperament bundle; stale template groups must not win.
  const base = 'persona' in pluginRaw && persisted
    ? (({ dynamics, sleepinessCfg, irritationCfg, ...rest }) => rest)(persisted)
    : persisted ?? {};
  const merged: Record<string, unknown> = { ...base, ...pluginRaw };
  if (!('scheduleItems' in merged) && persistedSchedule) merged.scheduleItems = persistedSchedule.items;
  return merged;
}

export class TemplateStore {
  constructor(
    private readonly backend: KeyedStoreBackend<TemplateState>,
    private readonly key = 'config:template',
    private readonly log: Logger = noopLog,
  ) {}

  async load(): Promise<TemplateState | null> {
    try {
      const raw = await this.backend.lookup(this.key);
      if (!raw || typeof raw !== 'object') return null;
      return templateFromConfig(resolveConfig(raw));
    } catch (error) {
      this.log.warn(`template load failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  async save(template: TemplateState): Promise<void> {
    try { await this.backend.register(this.key, template); }
    catch (error) { this.log.error(`template persist failed: ${error instanceof Error ? error.message : String(error)}`); }
  }
}

export class ScheduleStore {
  private readonly key: string;
  constructor(
    private readonly backend: KeyedStoreBackend<Record<string, unknown>>,
    key = 'config:schedule',
    private readonly log: Logger = noopLog,
  ) { this.key = key; }

  async load(): Promise<ScheduleState | null> {
    try {
      const raw = await this.backend.lookup(this.key);
      return sanitizeScheduleState(raw);
    } catch (error) {
      this.log.warn(`schedule load failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  async save(state: ScheduleState): Promise<void> {
    try { await this.backend.register(this.key, state as unknown as Record<string, unknown>); }
    catch (error) { this.log.error(`schedule persist failed: ${error instanceof Error ? error.message : String(error)}`); }
  }
}
