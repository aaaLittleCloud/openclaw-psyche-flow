/**
 * openclaw-psyche-flow — 模板 + 全局主日程的持久化。
 *
 * 全局模板是「所有 agent 新会话的初始值」，重置（psyche_state_reset）也还原到它。
 * 工具可改的模板字段（timezone/budgetChars/refreshMinutes/emotions/sleepinessCfg/
 * scheduleTypes/randomEventsEnabled/randomEvents）与全局主日程（scheduleItems）必须跨重启保留，
 * 因此用独立 openKeyedStoreV2 命名空间持久化；白名单 / allSessions / defaultAgentId /
 * allowSharedWrites（共享写管理员开关）仍由用户在 openclaw.json 管理、恒来自
 * api.pluginConfig，不在此持久化。
 */
import { resolveConfig, type ResolvedConfig } from './config.js';
import type { EmotionConfig } from './emotions.js';
import type { SleepinessCfg, ScheduleTypeDef } from './energy.js';
import type { RandomEvent } from './types.js';
import type { ScheduleItem } from './schedule.js';
import type { KeyedStoreBackend } from './state-store.js';

/** 持久化模板（可被工具修改、需跨重启保留的字段 + 全局主日程）。 */
export interface TemplateState {
  version: 1;
  timezone: string;
  budgetChars: number;
  refreshMinutes: number;
  emotions: EmotionConfig;
  sleepinessCfg: SleepinessCfg;
  initialSleepiness: number;
  scheduleTypes: ScheduleTypeDef[];
  randomEventsEnabled: boolean;
  randomEvents: RandomEvent[];
  scheduleItems: ScheduleItem[];
}

/** 从 ResolvedConfig 提取可持久化模板字段（不含 whitelist/allSessions/defaultAgentId）。 */
export function templateFromConfig(cfg: ResolvedConfig): TemplateState {
  return {
    version: 1,
    timezone: cfg.timezone,
    budgetChars: cfg.budgetChars,
    refreshMinutes: cfg.refreshMinutes,
    emotions: cfg.emotions,
    sleepinessCfg: cfg.sleepinessCfg,
    initialSleepiness: cfg.initialSleepiness,
    scheduleTypes: cfg.scheduleTypes,
    randomEventsEnabled: cfg.randomEventsEnabled,
    randomEvents: cfg.randomEvents,
    scheduleItems: cfg.scheduleItems,
  };
}

/** 清洗持久化读出的模板：非法/缺失字段回退默认（复用 resolveConfig），再提取；非对象返回 null。 */
export function sanitizeTemplateState(raw: unknown): TemplateState | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return templateFromConfig(resolveConfig(raw));
  }
  return null;
}

/** 模板持久化封装（键恒为 config:template，绝不 throw）。 */
export class TemplateStore {
  private readonly key: string;

  constructor(
    private readonly backend: KeyedStoreBackend<TemplateState>,
    key = 'config:template',
  ) {
    this.key = key;
  }

  async load(): Promise<TemplateState | null> {
    try {
      const raw = await this.backend.lookup(this.key);
      return sanitizeTemplateState(raw);
    } catch (error) {
      console.warn('psyche-flow: template load failed', error);
      return null;
    }
  }

  async save(template: TemplateState): Promise<void> {
    try {
      await this.backend.register(this.key, template);
    } catch (error) {
      console.warn('psyche-flow: template persist failed', error);
    }
  }
}
