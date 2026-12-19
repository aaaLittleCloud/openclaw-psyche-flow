/**
 * PsycheFlow 4.0 — shared per-turn context.
 *
 * The old job was to build the model step() env. That env is gone: state advance
 * now lives entirely in the bridge facade. This module keeps ONLY the two host
 * concepts the facade needs — local clock hour (timezone) and the active
 * schedule item (for rendering gains and sleep-mode translation).
 */
import type { ResolvedConfig } from './config.js';
import { currentActivity, localHourInZone, type CurrentActivity } from './schedule.js';
import type { ScheduleItem } from './types.js';

export interface TurnContext {
  localHour: number;
  activity: CurrentActivity;
}

/** Build the facade context for `now` from effective config plus this agent's schedule. */
export function stepContext(cfg: ResolvedConfig, now: number, agentSchedule: ScheduleItem[] = []): TurnContext {
  const activity = currentActivity([...cfg.scheduleItems, ...agentSchedule], now, cfg.timezone);
  return {
    activity,
    localHour: localHourInZone(now, cfg.timezone),
  };
}
