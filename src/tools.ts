/**
 * openclaw-psyche-flow — 7 model tools (pure JSON Schema + async execute, never throw).
 *
 * Each tool's execute returns { content:[{type:'text',text}], details }; any exception is converted
 * into a textual error rather than being thrown.
 * The agent identity is re-checked against the whitelist (fail-closed); agent state is read/written via the store.
 */
import crypto from 'node:crypto';
import { clamp } from './utils.js';
import { applySchedule, formatScheduleText, validateEntry } from './schedule.js';
import {
  sanitizeEvents, validateEventGroups, parseCron, type RandomEvent,
} from './events.js';
import { resolveConfig, sanitizeScheduleTypes, type ResolvedConfig } from './config.js';
import { defaultAgentState, resolveAgentState } from './state.js';
import type { AgentState } from './types.js';
import type { ScheduleTypeDef } from './energy.js';
import type { AgentStateStore } from './state-store.js';
import { authorizeTool, type AgentContextLike } from './whitelist.js';

const MAX_TOOL_ENTRIES = 50;

/** Dependencies for the tool factory. */
export interface ToolDeps {
  store: AgentStateStore;
  getConfig: () => ResolvedConfig;
  setConfig: (next: ResolvedConfig) => void;
}

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  details: { ok: boolean; summary: string };
}

type ExecuteFn = (toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<ToolResult>;

function ok(summary: string): ToolResult {
  return { content: [{ type: 'text', text: summary }], details: { ok: true, summary } };
}

function fail(summary: string): ToolResult {
  return { content: [{ type: 'text', text: summary }], details: { ok: false, summary } };
}

/** Compatible with OpenClaw's AnyAgentTool (parameters use pure JSON Schema; the runtime host parses them as JSON). */
export interface AnyTool {
  name: string;
  label?: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: ExecuteFn;
}

/* ------------------------------------------------ Event entry validation */

function describeEvent(ev: RandomEvent): string {
  return `${ev.name}（cron ${ev.cron}，概率 ${Math.round(ev.probability * 100)}%，持续 ${ev.durationMinutes} 分钟）`;
}

/** Incrementally merge scheduleTypes by id (keep existing agent-level rates, override with incoming items), then sanitize. */
function mergeScheduleTypes(current: ScheduleTypeDef[], incoming: unknown): ScheduleTypeDef[] {
  if (!Array.isArray(incoming)) return current;
  const merged = current.map((t) => ({ ...t })) as Array<Record<string, unknown>>;
  for (const item of incoming as Array<Record<string, unknown>>) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (id === '') continue;
    const idx = merged.findIndex((t) => t.id === id);
    if (idx === -1) merged.push({ ...item });
    else merged[idx] = { ...merged[idx], ...item };
  }
  return sanitizeScheduleTypes(merged);
}

interface ValidateEventEntryResult {
  ok: boolean;
  error?: string;
  entry?: Partial<RandomEvent>;
}

/** Validate a single event entry (add requires name/text/cron; update allows partial fields). */
function validateEventEntry(raw: unknown, partial: boolean): ValidateEventEntryResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '条目必须是对象' };
  }
  const e = raw as Record<string, unknown>;
  const problems: string[] = [];
  const entry: Partial<RandomEvent> = {};

  if (e.id !== undefined) {
    if (typeof e.id !== 'string' || e.id.trim() === '') problems.push('id 必须是非空字符串');
    else entry.id = e.id.trim();
  }
  if (partial && !entry.id) return { ok: false, error: 'update/remove 必须提供 id' };

  if (e.name !== undefined) {
    const s = typeof e.name === 'string' ? e.name.trim() : '';
    if (s === '') problems.push('事件名称不能为空');
    else if ([...s].length > 50) problems.push('事件名称不能超过 50 字');
    else entry.name = s;
  } else if (!partial) problems.push('缺少事件名称');

  if (e.text !== undefined) {
    const s = typeof e.text === 'string' ? e.text : '';
    if ([...s].length > 200) problems.push('事件文案不能超过 200 字');
    else entry.text = s;
  } else if (!partial) problems.push('缺少事件文案');

  if (e.cron !== undefined) {
    if (typeof e.cron !== 'string' || parseCron(e.cron) === null) {
      problems.push('cron 语法无效（字段序：分钟 小时 星期 日期 月份）');
    } else entry.cron = e.cron.trim();
  } else if (!partial) problems.push('缺少 cron');

  if (e.probability !== undefined && e.probability !== null) {
    const n = Number(e.probability);
    if (!Number.isFinite(n)) problems.push('probability 必须是数字');
    else entry.probability = clamp(n, 0, 1);
  } else if (!partial) entry.probability = 0.5;

  if (e.cooldownDays !== undefined) {
    const n = Number(e.cooldownDays);
    if (!Number.isFinite(n)) problems.push('cooldownDays 必须是数字');
    else entry.cooldownDays = clamp(n, 0, 30);
  } else if (!partial) entry.cooldownDays = 0;

  if (e.durationMinutes !== undefined) {
    const n = Number(e.durationMinutes);
    if (!Number.isFinite(n)) problems.push('durationMinutes 必须是数字');
    else entry.durationMinutes = clamp(n, 1, 1440);
  } else if (!partial) entry.durationMinutes = 60;

  if (e.sleepinessDelta !== undefined) {
    const n = Number(e.sleepinessDelta);
    if (!Number.isFinite(n)) problems.push('sleepinessDelta 必须是数字');
    else entry.sleepinessDelta = clamp(n, -50, 50);
  } else if (!partial) entry.sleepinessDelta = 0;

  if (e.emotionDeltas !== undefined) {
    if (e.emotionDeltas === null || typeof e.emotionDeltas !== 'object' || Array.isArray(e.emotionDeltas)) {
      problems.push('emotionDeltas 必须是对象');
    } else {
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(e.emotionDeltas as Record<string, unknown>)) {
        const n = Number(v);
        if (Number.isFinite(n)) out[k] = clamp(n, -0.5, 0.5);
      }
      entry.emotionDeltas = out;
    }
  } else if (!partial) entry.emotionDeltas = {};

  if (e.exclusiveGroup !== undefined) {
    const s = typeof e.exclusiveGroup === 'string' ? e.exclusiveGroup.trim() : '';
    if ([...s].length > 50) problems.push('互斥组名不能超过 50 字');
    else entry.exclusiveGroup = s;
  } else if (!partial) entry.exclusiveGroup = '';

  if (problems.length > 0) return { ok: false, error: problems.join('；') };
  return { ok: true, entry };
}

/* ------------------------------------------------ Tool factory */

/** Common input parsing for a single add/update/remove. */
function parseEntryList(params: Record<string, unknown>): { entries: unknown[]; error?: string } {
  const raw = params.entries;
  if (!Array.isArray(raw) || raw.length === 0) return { entries: [], error: 'entries 必须是非空数组' };
  if (raw.length > MAX_TOOL_ENTRIES) return { entries: [], error: `一次最多处理 ${MAX_TOOL_ENTRIES} 条` };
  return { entries: raw };
}

export function createTools(deps: ToolDeps, ctx: AgentContextLike): AnyTool[] {
  const { store, getConfig, setConfig } = deps;

  /** Resolve and validate the current agent (fail-closed): identity comes from the trusted toolContext at registration, not from model params. */
  async function agentFor(): Promise<{ state: AgentState; agentId: string } | null> {
    const cfg = getConfig();
    const decision = authorizeTool(ctx, cfg);
    if (!decision.allowed || !decision.agentId) return null;
    const state = await store.get(decision.agentId);
    return { state, agentId: decision.agentId };
  }

  /* ---------------------------- psyche_schedule_set */
  const scheduleSet: AnyTool = {
    name: 'psyche_schedule_set',
    description:
      '添加、修改或删除日程（作息表）。默认（scope=agent）只改当前 agent 的专属日程；scope=global 会修改所有 agent 共享的全局主日程（默认允许，管理员可设 allowSharedSchedule=false 关闭）。date 支持今天起未来一年内的任意日期，可一次批量添加多条；weekday 1-7 表示每周循环。新增日程必须提供 type（七类）：normal 其他 / sleep 睡眠 / rest 休息 / work 工作 / sport 运动 / social 社交 / leisure 娱乐——睡眠与休息降低困倦感，工作/运动/社交/娱乐增加困倦感，各类别还会让情绪向对应状态缓慢漂移。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'update', 'remove'], description: '操作类型' },
        scope: { type: 'string', enum: ['agent', 'global'], description: 'agent=当前 agent 专属（默认）；global=所有 agent 共享主日程（默认允许，可设 allowSharedSchedule=false 关闭）' },
        entries: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'update/remove 时必填' },
              title: { type: 'string', description: '事项名称，1-100字' },
              weekday: { type: 'integer', minimum: 1, maximum: 7, description: '星期，1=周一…7=周日，与 date 二选一' },
              date: { type: 'string', description: '日期 YYYY-MM-DD，与 weekday 二选一' },
              start: { type: 'string', description: '开始时间 HH:mm' },
              end: { type: 'string', description: '结束时间 HH:mm' },
              type: { type: 'string', enum: ['normal', 'sleep', 'rest', 'work', 'sport', 'social', 'leisure'], description: '日程类型（必填，决定困倦速率）' },
              note: { type: 'string', description: '备注，可选' },
            },
            required: ['title', 'start', 'end', 'type'],
          },
        },
      },
      required: ['action', 'entries'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      try {
        const cfg = getConfig();
        const action = params.action;
        if (action !== 'add' && action !== 'update' && action !== 'remove') {
          return fail('action 必须是 add、update 或 remove');
        }
        const { entries, error } = parseEntryList(params);
        if (error) return fail(error);

        const scope = params.scope === 'global' ? 'global' : 'agent';
        let tz = cfg.timezone;
        let agent: { state: AgentState; agentId: string } | null = null;
        if (scope === 'agent') {
          agent = await agentFor();
          if (!agent) return fail('无法确定当前 agent，请稍后重试');
          tz = resolveAgentState(agent.state, cfg).timezone;
        }

        const problems: string[] = [];
        const cleaned: Array<Record<string, unknown>> = [];
        for (const raw of entries) {
          if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
            problems.push('条目必须是对象');
            continue;
          }
          if (action === 'remove') {
            if (typeof (raw as Record<string, unknown>).id !== 'string' || (raw as Record<string, unknown>).id === '') {
              problems.push('删除日程必须提供 id');
              continue;
            }
            cleaned.push({ id: (raw as Record<string, unknown>).id });
            continue;
          }
          const result = validateEntry(raw, action === 'update', { now: Date.now(), timezone: tz });
          if (!result.ok) {
            problems.push(result.error);
            continue;
          }
          cleaned.push(result.entry as unknown as Record<string, unknown>);
        }
        if (problems.length > 0) return fail(problems.join('；'));
        if (cleaned.length === 0) return fail('没有可处理的条目');

        if (scope === 'global') {
          if (!cfg.allowSharedSchedule) {
            return fail('scope=global 需要管理员在 openclaw.json 开启 allowSharedSchedule 后才能写入全局主日程；默认只能改本 agent 专属日程。');
          }
          const authed = await agentFor();
          if (!authed) return fail('无法确定当前 agent，请稍后重试');
          const oldItems = cfg.scheduleItems;
          const result = applySchedule(oldItems, action as string, cleaned);
          setConfig(resolveConfig({ ...cfg, scheduleItems: result.items }));
          return ok(`已写入全局日程（所有 agent 共享，仅因用户明确要求执行）：${result.changed} 项已变更${result.errors.length > 0 ? `；${result.errors.join('；')}` : ''}`);
        }

        const oldItems = agent!.state.scheduleItems;
        const result = applySchedule(oldItems, action as string, cleaned);
        agent!.state.scheduleItems = result.items;
        agent!.state.updatedAt = Date.now();
        await store.set(agent!.agentId, agent!.state);
        const problems2 = result.errors.length > 0 ? `；${result.errors.join('；')}` : '';
        return ok(`已写入本 agent 专属日程：${result.changed} 项已变更${problems2}`);
      } catch (error) {
        return fail(`操作失败：${(error as Error)?.message ?? String(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_schedule_query */
  const scheduleQuery: AnyTool = {
    name: 'psyche_schedule_query',
    description: '查询日程安排（作息表）。缺省返回合并视图（全局主日程 + 本 agent 专属日程）；scope=agent 只查本 agent 专属日程；scope=global 只查全局主日程。可以按今天、明天、本周或全部范围查看。',
    parameters: {
      type: 'object',
      properties: {
        range: { type: 'string', enum: ['today', 'tomorrow', 'week', 'all'], description: '查询范围，默认 week' },
        scope: { type: 'string', enum: ['agent', 'global'], description: 'agent=仅本 agent；global=仅全局；缺省=合并视图' },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      try {
        const cfg = getConfig();
        const range = ['today', 'tomorrow', 'week', 'all'].includes(String(params.range)) ? String(params.range) : 'week';
        const scope = ['agent', 'global'].includes(String(params.scope)) ? String(params.scope) : 'merged';
        let items;
        let tz = cfg.timezone;
        if (scope === 'global') {
          const authed = await agentFor();
          if (!authed) return fail('无法确定当前 agent，请稍后重试');
          items = cfg.scheduleItems;
        } else {
          const agent = await agentFor();
          if (!agent) return fail('无法确定当前 agent，请稍后重试');
          const own = agent.state.scheduleItems;
          items = scope === 'agent' ? own : [...cfg.scheduleItems, ...own];
          tz = resolveAgentState(agent.state, cfg).timezone;
        }
        let summary = formatScheduleText(items, range, Date.now(), tz);
        if (summary.trim() === '') summary = '当前没有任何日程安排。';
        return ok(summary);
      } catch (error) {
        return fail(`查询失败：${(error as Error)?.message ?? String(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_event_set */
  const eventSet: AnyTool = {
    name: 'psyche_event_set',
    description: '添加、修改或删除本 agent 的随机事件（定时心情事件）。cron 五个字段顺序为「分钟 小时 星期 日期 月份」（星期 1=周一…7=周日，各字段 AND 语义，星期与日期/月份只能设置一侧，支持 *、单值、逗号列表、范围与步进）；cron 决定何时掷骰，probability（0..1）决定该时刻是否发生，同一互斥组内各事件概率之和不能超过 1。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'update', 'remove'], description: '操作类型' },
        entries: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'update/remove 时必填' },
              name: { type: 'string', description: '事件名称，1-50字' },
              text: { type: 'string', description: '事件文案，≤200字' },
              cron: { type: 'string', description: '定时表达式，字段序：分钟 小时 星期 日期 月份' },
              probability: { type: 'number', description: '匹配时刻的发生概率 0..1，默认 0.5' },
              cooldownDays: { type: 'number', description: '冷却天数 0..30，默认 0' },
              durationMinutes: { type: 'number', description: '生效时长（分钟）1..1440，默认 60' },
              sleepinessDelta: { type: 'number', description: '对困倦感的影响 ±50（正向=更困），默认 0' },
              emotionDeltas: { type: 'object', additionalProperties: { type: 'number' }, description: '对情绪分布的影响（百分比点，每值 ±0.5）' },
              exclusiveGroup: { type: 'string', description: '互斥组名（同组概率之和 ≤1），≤50字' },
            },
            required: ['name', 'text', 'cron'],
          },
        },
      },
      required: ['action', 'entries'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      try {
        const action = params.action;
        if (action !== 'add' && action !== 'update' && action !== 'remove') {
          return fail('action 必须是 add、update 或 remove');
        }
        const { entries, error } = parseEntryList(params);
        if (error) return fail(error);
        const agent = await agentFor();
        if (!agent) return fail('无法确定当前 agent，请稍后重试');

        const problems: string[] = [];
        const cleaned: Array<Partial<RandomEvent>> = [];
        for (const raw of entries) {
          if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
            problems.push('条目必须是对象');
            continue;
          }
          if (action === 'remove') {
            const id = (raw as Record<string, unknown>).id;
            if (typeof id !== 'string' || id === '') {
              problems.push('删除事件必须提供 id');
              continue;
            }
            cleaned.push({ id });
            continue;
          }
          const v = validateEventEntry(raw, action === 'update');
          if (!v.ok) {
            problems.push(v.error as string);
            continue;
          }
          cleaned.push(v.entry as Partial<RandomEvent>);
        }
        if (problems.length > 0) return fail(problems.join('；'));
        if (cleaned.length === 0) return fail('没有可处理的条目');

        const current = resolveAgentState(agent.state, getConfig()).randomEvents;
        let items = current.slice();
        const done: RandomEvent[] = [];
        let removed = 0;
        for (const entry of cleaned) {
          if (action === 'add') {
            if (items.length >= 50) {
              problems.push('事件总数已达上限 50');
              continue;
            }
            const item = sanitizeEvents([{ ...entry }])[0];
            if (!item) {
              problems.push('事件无效');
              continue;
            }
            const full = { ...item, id: crypto.randomUUID() };
            items.push(full);
            done.push(full);
          } else if (action === 'update') {
            const index = items.findIndex((it) => it.id === entry.id);
            if (index === -1) {
              problems.push(`找不到事件 ${entry.id}`);
              continue;
            }
            const merged = sanitizeEvents([{ ...items[index], ...entry, id: items[index].id }])[0];
            if (!merged) {
              problems.push(`事件 ${entry.id} 合并后无效`);
              continue;
            }
            items[index] = merged;
            done.push(merged);
          } else {
            const before = items.length;
            items = items.filter((it) => it.id !== entry.id);
            if (items.length === before) problems.push(`找不到事件 ${entry.id}`);
            else removed += 1;
          }
        }

        const group = validateEventGroups(items);
        if (group && group.ok === false) {
          return fail(group.error || '随机事件互斥组概率和超过 1');
        }

        agent.state.randomEvents = items;
        agent.state.updatedAt = Date.now();
        await store.set(agent.agentId, agent.state);

        const verb = action === 'add' ? '已添加' : action === 'update' ? '已更新' : '已删除';
        const lines: string[] = [];
        if (action === 'remove') lines.push(`${verb} ${removed} 个事件`);
        else if (done.length > 0) lines.push(`${verb} ${done.length} 个事件：${done.map(describeEvent).join('；')}`);
        for (const p of problems) lines.push(p);
        if (lines.length === 0) lines.push('没有发生任何变更');
        return ok(`已写入本 agent 随机事件：${lines.join('；')}`);
      } catch (error) {
        return fail(`操作失败：${(error as Error)?.message ?? String(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_event_query */
  const eventQuery: AnyTool = {
    name: 'psyche_event_query',
    description: '查看本 agent 已配置的随机事件（定时心情事件）列表与随机事件开关状态。cron 字段序为「分钟 小时 星期 日期 月份」；cron 决定何时掷骰，probability 决定该时刻是否发生。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_toolCallId, _params) {
      try {
        const agent = await agentFor();
        if (!agent) return fail('无法确定当前 agent，请稍后重试');
        const resolved = resolveAgentState(agent.state, getConfig());
        const events = resolved.randomEvents;
        const lines = [`随机事件${resolved.randomEventsEnabled === true ? '已开启' : '已关闭'}，共 ${events.length} 个：`];
        for (const ev of events) lines.push(`- ${describeEvent(ev)}`);
        if (events.length === 0) lines.push('（暂无事件。）');
        return ok(lines.join('\n'));
      } catch (error) {
        return fail(`查询失败：${(error as Error)?.message ?? String(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_config_set */
  const configSet: AnyTool = {
    name: 'psyche_config_set',
    description: '修改自己的心理状态设置。默认（scope=agent）只改当前 agent 自己的设置；scope=template 才写入全局模板（作为新 agent 默认值），且仅当管理员在 openclaw.json 开启 allowTemplateWrites 后才允许。可修改：timezone 时区、budgetChars 注入预算、refreshMinutes 时间粒度、randomEventsEnabled 随机事件开关、randomEvents 随机事件列表、emotions 情绪自动更新（updateEnabled/blend/debounceMinutes/timeoutMs/minConfidence/minTurns/categories——minTurns 为对话累积触发轮数阈值，categories 的 baseline 同时决定新 agent 初始情绪分布）、sleepinessCfg 困倦速率（drainPerReplyChar/idlePerHour）、sleepiness 当前困倦（仅 scope=agent，立即把当前困倦设为 0..100 的某个值）、initialSleepiness 初始困倦（仅 scope=template，作为新 agent 初始困倦）、scheduleTypes 日程类型速率（按 id 配置 sleepinessPerHour 与 emotionBias，增量合并）、voiceOutput 语音输出开关（仅 scope=agent，开启后按心情/困倦感提示本 agent 发语音的概率，供配了 TTS 模型的 agent 使用）。agent 白名单只能由用户在 openclaw.json 管理，本工具不能修改。',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['agent', 'template'], description: 'agent=写入当前 agent 自己的设置（默认）；template=写入全局模板（作为新 agent 默认值，需管理员开启 allowTemplateWrites）' },
        patch: {
          type: 'object',
          additionalProperties: true,
          description: '要修改的配置字段（timezone/budgetChars/refreshMinutes/randomEventsEnabled/randomEvents/emotions/sleepinessCfg/scheduleTypes/voiceOutput；scheduleTypes=日程类型速率数组，每项 {id, sleepinessPerHour(-20..20, 负向=恢复/正向=更困), emotionBias?}，按 id 增量合并；未知键会被忽略并在结果中提示）',
        },
      },
      required: ['patch'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      try {
        const cfg = getConfig();
        const patch = params.patch;
        if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
          return fail('patch 必须是对象');
        }
        const scope = params.scope === 'template' ? 'template' : 'agent';
        const allowed = ['timezone', 'budgetChars', 'refreshMinutes', 'randomEventsEnabled', 'randomEvents', 'emotions', 'sleepinessCfg', 'initialSleepiness', 'sleepiness', 'scheduleTypes', 'voiceOutput'];
        const filtered: Record<string, unknown> = {};
        const ignored: string[] = [];
        for (const key of Object.keys(patch as Record<string, unknown>)) {
          if (allowed.includes(key)) filtered[key] = (patch as Record<string, unknown>)[key];
          else ignored.push(key);
        }
        if (Object.keys(filtered).length === 0) {
          return fail(ignored.length > 0 ? `没有可修改的字段（未知键：${ignored.join('、')}）` : 'patch 不能为空');
        }

        // Partial override for emotions: when categories is missing, inherit the current template categories to avoid
        // accidentally falling back to the default categories.
        const resolvedPatch: Record<string, unknown> = { ...filtered };
        if (resolvedPatch.emotions && typeof resolvedPatch.emotions === 'object' && !Array.isArray(resolvedPatch.emotions)) {
          resolvedPatch.emotions = { ...cfg.emotions, ...(resolvedPatch.emotions as Record<string, unknown>) };
        }

        // scope=template: write the global template (defaults for new agents); scheduleTypes is merged by id
        // (consistent with the tool description).
        if (scope === 'template') {
          if (!cfg.allowTemplateWrites) {
            return fail('scope=template 需要管理员在 openclaw.json 开启 allowTemplateWrites 后才能写入全局模板；默认只能改本 agent 自己的设置。');
          }
          const authed = await agentFor();
          if (!authed) return fail('无法确定当前 agent，请稍后重试');
          const templatePatch: Record<string, unknown> = { ...resolvedPatch };
          // Agent-only fields never enter the template (sleepiness=set current sleepiness now; voiceOutput=this agent's voice switch).
          const agentOnly = ['sleepiness', 'voiceOutput'];
          const skipped = agentOnly.filter((k) => { const has = k in templatePatch; if (has) delete templatePatch[k]; return has; });
          if (Array.isArray(templatePatch.scheduleTypes)) {
            templatePatch.scheduleTypes = mergeScheduleTypes(cfg.scheduleTypes, templatePatch.scheduleTypes);
          }
          const next = resolveConfig({ ...cfg, ...templatePatch });
          setConfig(next);
          const updated = Object.keys(filtered).filter((k) => !agentOnly.includes(k));
          const skippedNote = skipped.length > 0 ? `；以下仅对当前 agent 生效（请改用 scope=agent）：${skipped.join('、')}` : '';
          const ignoredNote = ignored.length > 0 ? `；已忽略未知键：${ignored.join('、')}` : '';
          return ok(`已更新全局模板（新 agent 初始值）：${updated.join('、') || '（无）'}${skippedNote}${ignoredNote}`);
        }

        // scope=agent (default): write the current agent's own settings.
        const agent = await agentFor();
        if (!agent) return fail('无法确定当前 agent，请稍后重试');
        const next = resolveConfig({ ...cfg, ...resolvedPatch });
        const st = agent.state;
        const changed: string[] = [];
        if ('timezone' in filtered) { st.timezone = next.timezone; changed.push('timezone'); }
        if ('budgetChars' in filtered) { st.budgetChars = next.budgetChars; changed.push('budgetChars'); }
        if ('refreshMinutes' in filtered) { st.refreshMinutes = next.refreshMinutes; changed.push('refreshMinutes'); }
        if ('randomEventsEnabled' in filtered) { st.randomEventsEnabled = next.randomEventsEnabled; changed.push('randomEventsEnabled'); }
        if ('randomEvents' in filtered) { st.randomEvents = next.randomEvents; changed.push('randomEvents'); }
        if ('emotions' in filtered) {
          st.emotionUpdate = {
            updateEnabled: next.emotions.updateEnabled,
            blend: next.emotions.blend,
            debounceMinutes: next.emotions.debounceMinutes,
            timeoutMs: next.emotions.timeoutMs,
            minConfidence: next.emotions.minConfidence,
            minTurns: next.emotions.minTurns,
          };
          st.emotionCategories = next.emotions.categories.map((c) => ({ ...c }));
          changed.push('emotions');
        }
        if ('sleepinessCfg' in filtered) { st.sleepinessCfg = next.sleepinessCfg; changed.push('sleepinessCfg'); }
        // sleepiness=set current sleepiness now (agent semantics). initialSleepiness is template-only (the
        // new-agent initial value) — there is no agent-scope alias that treats it as current sleepiness.
        if ('sleepiness' in filtered) {
          const v = Number(filtered.sleepiness);
          if (Number.isFinite(v)) { st.sleepiness = clamp(v, 0, 100); st.sleepinessAt = Date.now(); changed.push('sleepiness'); }
        }
        const templateOnlyNote = 'initialSleepiness' in filtered ? 'initialSleepiness 仅 scope=template 有效，已忽略' : '';
        if ('scheduleTypes' in filtered) { st.scheduleTypes = mergeScheduleTypes(resolveAgentState(st, cfg).scheduleTypes, filtered.scheduleTypes); changed.push('scheduleTypes'); }
        if ('voiceOutput' in filtered) { st.voiceOutput = next.voiceOutput; changed.push('voiceOutput'); }
        st.updatedAt = Date.now();
        await store.set(agent.agentId, st);
        return ok(`已更新本 agent 配置：${changed.join('、')}${ignored.length > 0 ? `；已忽略未知键：${ignored.join('、')}` : ''}${templateOnlyNote !== '' ? `；${templateOnlyNote}` : ''}`);
      } catch (error) {
        return fail(`配置无效：${(error as Error)?.message ?? String(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_config_query */
  const configQuery: AnyTool = {
    name: 'psyche_config_query',
    description: '查看自己当前的心理状态设置摘要：情绪自动更新（开关与混合比）、困倦参数与七类日程速率、随机事件开关与数量、白名单状态等。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_toolCallId, _params) {
      try {
        const cfg = getConfig();
        const agent = await agentFor();
        if (!agent) return fail('无法确定当前 agent，请稍后重试');
        const st = resolveAgentState(agent.state, cfg);
        const lines = [
          `时区：${st.timezone}；注入预算 ${st.budgetChars} 字；时间粒度 ${st.refreshMinutes} 分钟`,
          `情绪自动更新：${st.emotionUpdate.updateEnabled ? '开启' : '关闭'}，混合比 ${Math.round(st.emotionUpdate.blend * 100)}%，置信度门槛 ${Math.round(st.emotionUpdate.minConfidence)}%，防抖 ${st.emotionUpdate.debounceMinutes} 分钟，累积触发 ≥${st.emotionUpdate.minTurns} 轮，推理超时 ${Math.round(st.emotionUpdate.timeoutMs / 1000)}s`,
          `困倦感：回复每字 +${st.sleepinessCfg.drainPerReplyChar}、空闲每小时 +${st.sleepinessCfg.idlePerHour}`,
          `日程速率（正向=更困、负向=恢复）：${st.scheduleTypes.map((t) => `${t.name} ${t.sleepinessPerHour >= 0 ? '+' : ''}${t.sleepinessPerHour}`).join('、')}`,
          `随机事件：${st.randomEventsEnabled ? '开启' : '关闭'}，共 ${st.randomEvents.length} 个`,
          `语音输出：${st.voiceOutput ? '开启' : '关闭'}`,
        ];
        const wl = cfg.allSessions ? '全部 agent' : `${cfg.whitelist.length} 个 agent`;
        lines.push(`白名单：${wl}（白名单仅可在 openclaw.json 修改）`);
        return ok(lines.join('\n'));
      } catch (error) {
        return fail(`查询失败：${(error as Error)?.message ?? String(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_state_reset */
  const stateReset: AnyTool = {
    name: 'psyche_state_reset',
    description:
      '把当前 agent 的心理状态重置为模板初始值。scope=all（默认）整体重置；也可单独重置某一类：emotions=情绪分布与情绪历史、sleepiness=困倦值、schedule=本 agent 专属日程、events=随机事件运行时状态（进行中效果/冷却/掷骰记录）、config=各项配置参数（时区/注入预算/时间粒度/情绪更新参数/情绪类别/困倦速率/日程速率/随机事件列表与开关）。',
    parameters: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['all', 'emotions', 'sleepiness', 'schedule', 'events', 'config'],
          description: '重置范围，默认 all',
        },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      try {
        const cfg = getConfig();
        const agent = await agentFor();
        if (!agent) return fail('无法确定当前 agent，请稍后重试');
        const scope = ['all', 'emotions', 'sleepiness', 'schedule', 'events', 'config'].includes(String(params.scope))
          ? String(params.scope)
          : 'all';
        const fresh = defaultAgentState(agent.agentId, cfg);
        if (scope === 'all') {
          await store.set(agent.agentId, fresh);
          return ok('已整体重置当前 agent 状态为模板初始值（情绪/困倦/日程/事件/配置均已还原）。');
        }

        const st = agent.state;
        const now = Date.now();
        const label: Record<string, string> = { emotions: '情绪', sleepiness: '困倦', schedule: '日程', events: '随机事件', config: '配置' };
        if (scope === 'emotions') {
          st.emotions = fresh.emotions;
          st.lastMoodUpdate = fresh.lastMoodUpdate;
          st.moodHistory = fresh.moodHistory;
        } else if (scope === 'sleepiness') {
          st.sleepiness = fresh.sleepiness;
          st.sleepinessAt = fresh.sleepinessAt;
        } else if (scope === 'schedule') {
          st.scheduleItems = [];
        } else if (scope === 'events') {
          st.activeEffects = [];
          st.eventLastHit = {};
          st.eventLastMinute = {};
        } else if (scope === 'config') {
          // Deleting config override fields reverts them to unset (reads fall back to the global config).
          delete st.timezone;
          delete st.budgetChars;
          delete st.refreshMinutes;
          delete st.emotionUpdate;
          delete st.emotionCategories;
          delete st.sleepinessCfg;
          delete st.scheduleTypes;
          delete st.randomEvents;
          delete st.randomEventsEnabled;
          delete st.voiceOutput;
        }
        st.updatedAt = now;
        await store.set(agent.agentId, st);
        return ok(`已重置当前 agent 的${label[scope]}为模板初始值。`);
      } catch (error) {
        return fail(`重置失败：${(error as Error)?.message ?? String(error)}`);
      }
    },
  };

  return [scheduleSet, scheduleQuery, eventSet, eventQuery, configSet, configQuery, stateReset];
}
