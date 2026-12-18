/**
 * PsycheFlow 1.0 — eight model tools (pure JSON Schema + async execute, never throw).
 *
 * Identity comes from the host's trusted toolContext, never from model params. Every write goes through
 * the per-agent lock and the same step() operator the hooks use, so a tool edit can never interleave with
 * an accrual. All model-facing strings live in messages.ts.
 */
import crypto from 'node:crypto';
import { applySchedule, formatScheduleText, validateEntry } from './schedule.js';
import {
  sanitizeEvents, validateEventGroups, validateEventEntry,
  type RandomEvent,
} from './events.js';
import { EMOTION_IDS, EMOTION_NAMES, sharesOf } from './model/emotions.js';
import { personaLine } from './model/personas.js';
import { validateConfigPatch } from './config-patch.js';
import { INJECTION_LIMITS, resolveConfig, resolveForAgent, type ResolvedConfig } from './config.js';
import { defaultAgentState } from './state.js';
import { step } from './model/step.js';
import { stepContext } from './step-context.js';
import { TOOL_DESCRIPTIONS } from './messages.js';
import type { AgentState, AgentOverrides } from './types.js';
import type { AgentStateStore } from './state-store.js';
import { authorizeTool, type AgentContextLike } from './whitelist.js';

const MAX_TOOL_ENTRIES = 50;
const NOT_WHITELISTED =
  'You are not on the psyche-flow whitelist. Ask the admin to add you to the whitelist in openclaw.json, or remove the psyche-flow tools from your tool allowlist.';

/** Dependencies for the tool factory. */
export interface ToolDeps {
  store: AgentStateStore;
  getConfig: () => ResolvedConfig;
  setConfig: (next: ResolvedConfig) => void;
  setSchedule: (items: ResolvedConfig['scheduleItems']) => void;
}

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  details: { ok: boolean; summary: string };
}
type ExecuteFn = (toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<ToolResult>;

export interface AnyTool {
  name: string;
  label?: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: ExecuteFn;
}

const ok = (summary: string): ToolResult => ({ content: [{ type: 'text', text: summary }], details: { ok: true, summary } });
const fail = (summary: string): ToolResult => ({ content: [{ type: 'text', text: summary }], details: { ok: false, summary } });
const errText = (error: unknown): string => (error as Error)?.message ?? String(error);

/* ------------------------------------------------ Event entry validation */

function describeEvent(ev: RandomEvent): string {
  const emo = Object.entries(ev.emotionDelta ?? {})
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && entry[1] !== 0);
  const delta = emo.length > 0 ? `, delta ${emo.map(([k, v]) => `${k} ${v > 0 ? '+' : ''}${v}`).join(' ')}` : '';
  const sleep = Number(ev.sleepinessDelta) !== 0 ? `, sleepiness ${Number(ev.sleepinessDelta) > 0 ? '+' : ''}${ev.sleepinessDelta}` : '';
  return `${ev.name} (id ${ev.id}, cron ${ev.cron}, probability ${Math.round(ev.probability * 100)}%, lasts ${ev.durationMinutes} min${delta}${sleep})`;
}

function parseEntryList(params: Record<string, unknown>): { entries: unknown[]; error?: string } {
  const raw = params.entries;
  if (!Array.isArray(raw) || raw.length === 0) return { entries: [], error: 'entries must be a non-empty array' };
  if (raw.length > MAX_TOOL_ENTRIES) return { entries: [], error: `At most ${MAX_TOOL_ENTRIES} entries per call` };
  return { entries: raw };
}

function validateScheduleEntries(entries: unknown[], action: string, tz: string): { cleaned: Array<Record<string, unknown>>; error?: string } {
  const problems: string[] = [];
  const cleaned: Array<Record<string, unknown>> = [];
  for (const raw of entries) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) { problems.push('Entry must be an object'); continue; }
    if (action === 'remove') {
      const id = (raw as Record<string, unknown>).id;
      if (typeof id !== 'string' || id === '') { problems.push('Removing a schedule entry requires an id'); continue; }
      cleaned.push({ id });
      continue;
    }
    const result = validateEntry(raw, action === 'update', { now: Date.now(), timezone: tz });
    if (!result.ok) { problems.push(result.error); continue; }
    cleaned.push(result.entry as unknown as Record<string, unknown>);
  }
  if (problems.length > 0) return { cleaned: [], error: problems.join('; ') };
  if (cleaned.length === 0) return { cleaned: [], error: 'No entries to process' };
  return { cleaned };
}

/* ------------------------------------------------ Tool factory */

export function createTools(deps: ToolDeps, ctx: AgentContextLike): AnyTool[] {
  const { store, getConfig, setConfig, setSchedule } = deps;

  function authorizedAgentId(): string | null {
    const decision = authorizeTool(ctx, getConfig());
    return decision.allowed && decision.agentId ? decision.agentId : null;
  }
  async function agentFor(): Promise<{ state: AgentState; agentId: string } | null> {
    const agentId = authorizedAgentId();
    if (!agentId) return null;
    return { state: await store.get(agentId), agentId };
  }

  const emotionSchema: Record<string, unknown> = Object.fromEntries(
    EMOTION_IDS.map((id) => [id, { type: 'number', minimum: -1, maximum: 1 }]),
  );

  /* ---------------------------- psyche_schedule_set */
  const scheduleSet: AnyTool = {
    name: 'psyche_schedule_set',
    description: TOOL_DESCRIPTIONS.scheduleSet,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'update', 'remove'] },
        scope: { type: 'string', enum: ['agent', 'global'] },
        entries: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              weekday: { type: 'integer', minimum: 1, maximum: 7 },
              date: { type: 'string' },
              start: { type: 'string' },
              end: { type: 'string' },
              note: { type: 'string' },
              sleepinessRate: { type: 'number', minimum: -1, maximum: 1 },
              voiceGain: { type: 'number', minimum: 0, maximum: 2 },
              stickerGain: { type: 'number', minimum: 0, maximum: 2 },
            },
          },
        },
      },
      required: ['action', 'entries'],
      additionalProperties: false,
    },
    async execute(_id, params) {
      try {
      const cfg = getConfig();
      const agentId = authorizedAgentId();
      if (!agentId) return fail(NOT_WHITELISTED);
      const action = String(params.action ?? '');
      if (action !== 'add' && action !== 'update' && action !== 'remove') return fail('action must be add, update or remove');
      const { entries, error } = parseEntryList(params);
      if (error) return fail(error);
      const scope = params.scope === 'global' ? 'global' : 'agent';
      if (scope === 'global') {
        const v = validateScheduleEntries(entries, action, cfg.timezone);
        if (v.error) return fail(v.error);
        const result = applySchedule(cfg.scheduleItems, action, v.cleaned);
        setSchedule(result.items);
        const idNote = result.ids.length > 0 ? `; ids: ${result.ids.join(', ')}` : '';
        return ok(`Wrote the global schedule: ${result.changed} changed${idNote}${result.errors.length > 0 ? `; ${result.errors.join('; ')}` : ''}`);
      }
      return store.mutate(agentId, (s) => {
        const tz = resolveForAgent(cfg, s.overrides).timezone;
        const v = validateScheduleEntries(entries, action, tz);
        if (v.error) return fail(v.error);
        const result = applySchedule(s.scheduleItems, action, v.cleaned);
        s.scheduleItems = result.items;
        const idNote = result.ids.length > 0 ? `; ids: ${result.ids.join(', ')}` : '';
        return ok(`Wrote this agent's schedule: ${result.changed} changed${idNote}${result.errors.length > 0 ? `; ${result.errors.join('; ')}` : ''}`);
      });
    } catch (error) {
      return fail(`Operation failed: ${errText(error)}`);
    }
    },
  };

  /* ---------------------------- psyche_schedule_query */
  const scheduleQuery: AnyTool = {
    name: 'psyche_schedule_query',
    description: TOOL_DESCRIPTIONS.scheduleQuery,
    parameters: {
      type: 'object',
      properties: {
        range: { type: 'string', enum: ['today', 'tomorrow', 'week', 'all'] },
        scope: { type: 'string', enum: ['agent', 'global'] },
      },
      additionalProperties: false,
    },
    async execute(_id, params) {
      try {
        const cfg = getConfig();
        const range = ['today', 'tomorrow', 'week', 'all'].includes(String(params.range)) ? String(params.range) : 'week';
        const scope = ['agent', 'global'].includes(String(params.scope)) ? String(params.scope) : 'merged';
        const agent = await agentFor();
        if (!agent) return fail(NOT_WHITELISTED);
        const tz = resolveForAgent(cfg, agent.state.overrides).timezone;
        let items;
        if (scope === 'global') items = cfg.scheduleItems;
        else if (scope === 'agent') items = agent.state.scheduleItems;
        else items = [...cfg.scheduleItems, ...agent.state.scheduleItems];
        let summary = formatScheduleText(items, range, Date.now(), tz, true);
        if (summary.trim() === '') summary = 'No schedule entries at the moment.';
        return ok(summary);
      } catch (error) {
        return fail(`Query failed: ${errText(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_event_set */
  const eventSet: AnyTool = {
    name: 'psyche_event_set',
    description: TOOL_DESCRIPTIONS.eventSet,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'update', 'remove'] },
        entries: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' }, name: { type: 'string' }, text: { type: 'string' }, cron: { type: 'string' },
              probability: { type: 'number', minimum: 0, maximum: 1 },
              cooldownDays: { type: 'number', minimum: 0, maximum: 30 },
              durationMinutes: { type: 'number', minimum: 1, maximum: 1440 },
              exclusiveGroup: { type: 'string' },
              emotionDelta: { type: 'object', additionalProperties: false, maxProperties: 3, properties: emotionSchema },
              sleepinessDelta: { type: 'number', minimum: -100, maximum: 100 },
            },
          },
        },
      },
      required: ['action', 'entries'],
      additionalProperties: false,
    },
    async execute(_id, params) {
      try {
        const agentId = authorizedAgentId();
        if (!agentId) return fail(NOT_WHITELISTED);
        const action = String(params.action ?? '');
        if (action !== 'add' && action !== 'update' && action !== 'remove') return fail('action must be add, update or remove');
        const { entries, error } = parseEntryList(params);
        if (error) return fail(error);
        return store.mutate(agentId, (agent) => {
          const problems: string[] = [];
          const cleaned: Array<Partial<RandomEvent>> = [];
          for (const raw of entries) {
            if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) { problems.push('Entry must be an object'); continue; }
            if (action === 'remove') {
              const id = (raw as Record<string, unknown>).id;
              if (typeof id !== 'string' || id === '') { problems.push('Removing an event requires an id'); continue; }
              cleaned.push({ id });
              continue;
            }
            const v = validateEventEntry(raw, action === 'update');
            if (!v.ok) { problems.push(v.error as string); continue; }
            cleaned.push(v.entry as Partial<RandomEvent>);
          }
          if (problems.length > 0) return fail(problems.join('; '));
          if (cleaned.length === 0) return fail('No entries to process');

          const current = agent.overrides.randomEvents ?? getConfig().randomEvents;
          let items = current.slice();
          const done: RandomEvent[] = [];
          let removed = 0;
          for (const entry of cleaned) {
            if (action === 'add') {
              if (items.length >= 50) { problems.push('Event count already at the 50 limit'); continue; }
              const wantedId = entry.id ?? crypto.randomUUID();
              if (items.some((it) => it.id === wantedId)) {
                problems.push(`Event id "${wantedId}" already exists; use action=update or omit id`);
                continue;
              }
              const item = sanitizeEvents([{ ...entry, id: wantedId }])[0];
              if (!item) { problems.push('Event invalid'); continue; }
              items.push(item); done.push(item);
            } else if (action === 'update') {
              const index = items.findIndex((it) => it.id === entry.id);
              if (index === -1) { problems.push(`Event ${entry.id} not found`); continue; }
              const merged = sanitizeEvents([{ ...items[index], ...entry, id: items[index].id }])[0];
              if (!merged) { problems.push(`Event ${entry.id} invalid after merge`); continue; }
              items[index] = merged; done.push(merged);
            } else {
              const before = items.length;
              items = items.filter((it) => it.id !== entry.id);
              if (items.length === before) problems.push(`Event ${entry.id} not found`);
              else removed += 1;
            }
          }
          const group = validateEventGroups(items);
          if (group && group.ok === false) return fail(group.error || 'Random event exclusive group probability sum exceeds 1');
          agent.overrides.randomEvents = items;
          const verb = action === 'add' ? 'Added' : action === 'update' ? 'Updated' : 'Removed';
          const lines: string[] = [];
          if (action === 'remove') lines.push(`${verb} ${removed} event(s)`);
          else if (done.length > 0) lines.push(`${verb} ${done.length} event(s): ${done.map(describeEvent).join('; ')}`);
          for (const p of problems) lines.push(p);
          if (lines.length === 0) lines.push('No changes were made');
          return ok(`Wrote this agent's random events: ${lines.join('; ')}`);
        });
      } catch (error) {
        return fail(`Operation failed: ${errText(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_event_query */
  const eventQuery: AnyTool = {
    name: 'psyche_event_query',
    description: TOOL_DESCRIPTIONS.eventQuery,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      try {
        const agent = await agentFor();
        if (!agent) return fail(NOT_WHITELISTED);
        const cfg = resolveForAgent(getConfig(), agent.state.overrides);
        const events = cfg.randomEvents;
        const lines = [`Random events ${cfg.randomEventsEnabled ? 'enabled' : 'disabled'}, ${events.length} total:`];
        for (const ev of events) lines.push(`- ${describeEvent(ev)}`);
        if (events.length === 0) lines.push('(No events yet.)');
        return ok(lines.join('\n'));
      } catch (error) {
        return fail(`Query failed: ${errText(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_config_set */
  const configSet: AnyTool = {
    name: 'psyche_config_set',
    description: TOOL_DESCRIPTIONS.configSet,
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['agent', 'global'] },
        patch: { type: 'object', additionalProperties: true },
      },
      required: ['patch'],
      additionalProperties: false,
    },
    async execute(_id, params) {
      try {
        const cfg = getConfig();
        const agentId = authorizedAgentId();
        if (!agentId) return fail(NOT_WHITELISTED);
        const { filtered, ignored, error } = validateConfigPatch(params.patch, MAX_TOOL_ENTRIES);
        if (error) return fail(error);
        const scope = params.scope === 'global' ? 'global' : 'agent';

        if (scope === 'global') {
          const agentOnly = ['sleepiness', 'irritation', 'voiceOutput', 'stickersOutput'];
          const skipped = agentOnly.filter((k) => { const has = k in filtered; if (has) delete filtered[k]; return has; });
          const updated = Object.keys(filtered);
          if (updated.length > 0) setConfig(resolveConfig({ ...cfg, ...filtered }));
          const skippedNote = skipped.length > 0 ? `; only apply to the current agent (use scope=agent): ${skipped.join(', ')}` : '';
          const ignoredNote = ignored.length > 0 ? `; ignored unknown keys: ${ignored.join(', ')}` : '';
          return ok(`Updated global defaults: ${updated.join(', ') || '(none)'}${skippedNote}${ignoredNote}`);
        }

        return store.mutate(agentId, (st) => {
          const o: AgentOverrides = { ...st.overrides };
          if ('persona' in filtered) o.persona = filtered.persona as AgentOverrides['persona'];
          if ('timezone' in filtered) o.timezone = String(filtered.timezone).trim();
          if ('refreshMinutes' in filtered) o.refreshMinutes = Math.round(Number(filtered.refreshMinutes));
          if ('randomEventsEnabled' in filtered) o.randomEventsEnabled = Boolean(filtered.randomEventsEnabled);
          if ('randomEvents' in filtered) o.randomEvents = filtered.randomEvents as RandomEvent[];
          if ('dynamics' in filtered) o.dynamics = resolveConfig({ ...cfg, dynamics: filtered.dynamics }).dynamics;
          if ('sleepinessCfg' in filtered) o.sleepinessCfg = resolveConfig({ ...cfg, sleepinessCfg: filtered.sleepinessCfg }).sleepinessCfg;
          if ('irritationCfg' in filtered) o.irritationCfg = resolveConfig({ ...cfg, irritationCfg: filtered.irritationCfg }).irritationCfg;
          if ('voiceOutput' in filtered) o.voiceOutput = Boolean(filtered.voiceOutput);
          if ('stickersOutput' in filtered) o.stickersOutput = Boolean(filtered.stickersOutput);
          st.overrides = o;
          // Direct scalar writes go through the same step() operator as every other state change.
          if ('sleepiness' in filtered || 'irritation' in filtered) {
            const now = Date.now();
            const effective = resolveForAgent(cfg, o);
            const { env } = stepContext(effective, now);
            const r = step(st.core, now, env, {
              setS: 'sleepiness' in filtered ? Number(filtered.sleepiness) : undefined,
              setIrritation: 'irritation' in filtered ? Number(filtered.irritation) : undefined,
            });
            st.core = r.state;
          }
          const ignoredNote = ignored.length > 0 ? `; ignored unknown keys: ${ignored.join(', ')}` : '';
          return ok(`Updated this agent's settings: ${Object.keys(filtered).join(', ')}${ignoredNote}`);
        });
      } catch (error) {
        return fail(`Operation failed: ${errText(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_config_query */
  const configQuery: AnyTool = {
    name: 'psyche_config_query',
    description: TOOL_DESCRIPTIONS.configQuery,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      try {
        const agent = await agentFor();
        if (!agent) return fail(NOT_WHITELISTED);
        const cfg = resolveForAgent(getConfig(), agent.state.overrides);
        const d = cfg.dynamics;
        const lines = [
          personaLine(cfg.persona),
          `Emotion model: Plutchik 8 (${EMOTION_IDS.join(', ')}); opposite pairs ease each other automatically.`,
          `Emotion baselines/half-lives: ${EMOTION_IDS.map((id) => `${id} b=${d[id].baseline.toFixed(3)} h=${d[id].halfLifeHours}h`).join('; ')}`,
          `Sleepiness: text +${cfg.sleepinessCfg.drainPerChar}/char; voice +${cfg.sleepinessCfg.voiceDrainPerChar}/char; sticker +${cfg.sleepinessCfg.stickerDrainPerItem}/item; media +${cfg.sleepinessCfg.mediaDrainPerItem}/item; circadian ±${cfg.sleepinessCfg.circadianAmplitude} peaking ${cfg.sleepinessCfg.circadianPeakHour}:00; baseline pressure ${cfg.sleepinessCfg.baselinePressureRate}/h`,
          `Friction: text +${cfg.irritationCfg.textPerChar}/char; voice +${cfg.irritationCfg.voicePerChar}/char; sticker +${cfg.irritationCfg.stickerPerItem}/item; media +${cfg.irritationCfg.mediaPerItem}/item; half-life ${cfg.irritationCfg.halfLifeHours}h`,
          `Random events: ${cfg.randomEventsEnabled ? 'on' : 'off'}, ${cfg.randomEvents.length} total`,
          `Voice output: ${cfg.voiceOutput ? 'on' : 'off'}; sticker output: ${cfg.stickersOutput ? 'on' : 'off'}`,
          `Injection mode: ${cfg.injectionMode} (${INJECTION_LIMITS[cfg.injectionMode]} chars)`,
        ];
        const wl = getConfig().allSessions ? 'all agents' : getConfig().whitelist.length > 0 ? getConfig().whitelist.join(', ') : 'none';
        lines.push(`Whitelist: ${wl} (editable only in openclaw.json)`);
        return ok(lines.join('\n'));
      } catch (error) {
        return fail(`Query failed: ${errText(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_state_reset */
  const stateReset: AnyTool = {
    name: 'psyche_state_reset',
    description: TOOL_DESCRIPTIONS.stateReset,
    parameters: {
      type: 'object',
      properties: { scope: { type: 'string', enum: ['all', 'emotions', 'sleepiness', 'irritation', 'schedule', 'events', 'config'] } },
      additionalProperties: false,
    },
    async execute(_id, params) {
      try {
        const cfg = getConfig();
        const agentId = authorizedAgentId();
        if (!agentId) return fail(NOT_WHITELISTED);
        const scope = ['all', 'emotions', 'sleepiness', 'irritation', 'schedule', 'events', 'config'].includes(String(params.scope)) ? String(params.scope) : 'all';
        return store.withAgentLock(agentId, async () => {
          const st = await store.get(agentId);
          const fresh = defaultAgentState(agentId, cfg);
          if (scope === 'all') { await store.set(agentId, fresh); return ok("Reset this agent's full state to template initial values."); }
          if (scope === 'emotions') st.core = { ...st.core, logits: fresh.core.logits, updatedAt: Date.now() };
          else if (scope === 'sleepiness') st.core = { ...st.core, S: fresh.core.S, sleepinessAt: Date.now() };
          else if (scope === 'irritation') st.core = { ...st.core, irritation: 0, irritationAt: Date.now() };
          else if (scope === 'schedule') st.scheduleItems = [];
          else if (scope === 'events') { st.activeEffects = []; st.eventLastHit = {}; st.eventLastMinute = {}; }
          else if (scope === 'config') st.overrides = {};
          await store.set(agentId, st);
          return ok(`Reset this agent's ${scope} to template initial values.`);
        });
      } catch (error) {
        return fail(`Reset failed: ${errText(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_feel */
  const feel: AnyTool = {
    name: 'psyche_feel',
    description: TOOL_DESCRIPTIONS.feel,
    parameters: {
      type: 'object',
      properties: {
        deltas: { type: 'object', additionalProperties: false, maxProperties: 3, description: 'Changed emotions only, each −1..1 (+ = stronger); at most 3 keys.', properties: emotionSchema },
      },
      required: ['deltas'],
      additionalProperties: false,
    },
    async execute(_id, params) {
      try {
        const agentId = authorizedAgentId();
        if (!agentId) return fail(NOT_WHITELISTED);
        const deltas = params.deltas;
        if (!deltas || typeof deltas !== 'object' || Array.isArray(deltas)) return fail('Provide deltas as an object of changed emotions');
        const entries = Object.entries(deltas as Record<string, unknown>);
        if (entries.length > 3) return fail('Provide at most 3 emotion deltas');
        for (const [k, v] of entries) {
          if (!(EMOTION_IDS as readonly string[]).includes(k)) return fail(`Unknown emotion "${k}"`);
          if (typeof v !== 'number' || !Number.isFinite(v) || v < -1 || v > 1) return fail(`Invalid delta for ${k}: expected a number in -1..1`);
        }
        const keys = entries.filter(([, v]) => Number(v) !== 0);
        if (keys.length === 0) return fail('Provide at least one non-zero emotion delta');
        return store.withAgentLock(agentId, async () => {
          const st = await store.get(agentId);
          const now = Date.now();
          const cfg = resolveForAgent(getConfig(), st.overrides);
          const { env } = stepContext(cfg, now);
          const result = step(st.core, now, env, { mood: deltas });
          st.core = result.state;
          const shares = sharesOf(st.core.logits);
          const parts = EMOTION_IDS
            .filter((id) => shares[id] >= 0.05)
            .map((id) => `${EMOTION_NAMES[id]} ${Math.round(shares[id] * 100)}%`);
          const note = `Self-reported: ${parts.join(', ') || '(no noticeable change)'}${result.ignored > 0 ? ` (${result.ignored} ignored, limit 3)` : ''}`;
          await store.set(agentId, st);
          return ok(`Recorded your inner state: ${result.applied} emotion(s) changed. ${note}`);
        });
      } catch (error) {
        return fail(`Could not record inner state: ${errText(error)}`);
      }
    },
  };

  return [scheduleSet, scheduleQuery, eventSet, eventQuery, configSet, configQuery, stateReset, feel];
}
