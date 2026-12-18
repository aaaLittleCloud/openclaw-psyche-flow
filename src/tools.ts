/**
 * openclaw-psyche-flow — eight model tools (pure JSON Schema + async execute, never throw).
 *
 * Each tool's execute returns { content:[{type:'text',text}], details }; any exception is converted
 * into a textual error rather than being thrown.
 * The agent identity is re-checked against the whitelist (fail-closed); agent state is read/written via the store.
 *
 * updatedAt is the emotion-decay clock: only writes that actually change emotions (psyche_feel,
 * event hits) advance it. Edits that leave emotions untouched deliberately keep it, so accumulated
 * decay is settled on the next advance rather than silently discarded.
 */
import crypto from 'node:crypto';
import { laterTimestamp } from './utils.js';
import { applySchedule, formatScheduleText, validateEntry, isValidTimezone } from './schedule.js';
import {
  sanitizeEvents, validateEventGroups, ensureEventIds, parseCron, RESERVED_EVENT_IDS, sanitizeEmotionDelta,
  type RandomEvent,
} from './events.js';
import { EMOTION_IDS, DELTA_IDS } from './emotions.js';
import { INJECTION_LIMITS, resolveConfig, type ResolvedConfig } from './config.js';
import { applyMoodDeltas, displayShares, sharpenEmotions } from './mood-math.js';
import { advanceEmotionState } from './advance.js';
import { defaultAgentState, resolveAgentState } from './state.js';
import type { AgentState } from './types.js';
import type { AgentStateStore } from './state-store.js';
import { authorizeTool, type AgentContextLike } from './whitelist.js';

const MAX_TOOL_ENTRIES = 50;

/** Fail-closed message for agents that are not on the whitelist (or cannot be resolved to one). */
const NOT_WHITELISTED =
  'You are not on the psyche-flow whitelist. Ask the admin to add you to the whitelist in openclaw.json, or remove the psyche-flow tools from your tool allowlist.';

/**
 * Merge a partial per-medium rate patch (sleepinessCfg / disgustCfg) onto the current effective value.
 * Both configs are flat sets of four rates, so a shallow merge suffices.
 */
function mergeRateCfgPatch(current: unknown, patch: unknown): Record<string, unknown> {
  const asRecord = (v: unknown): Record<string, unknown> | null =>
    (v && typeof v === 'object' && !Array.isArray(v)) ? v as Record<string, unknown> : null;
  return { ...(asRecord(current) ?? {}), ...(asRecord(patch) ?? {}) };
}

/** Dependencies for the tool factory. */
export interface ToolDeps {
  store: AgentStateStore;
  getConfig: () => ResolvedConfig;
  setConfig: (next: ResolvedConfig) => void;
  /** Persist the global master schedule (scheduleItems) only — NOT the whole template. */
  setSchedule: (items: ResolvedConfig['scheduleItems']) => void;
  /** Template fields the admin explicitly locked in openclaw.json (tool edits to these are ignored). */
  getLockedTemplateFields?: () => ReadonlySet<string>;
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
  const emo = Object.entries(ev.emotionDelta ?? {})
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && entry[1] !== 0);
  const delta = emo.length > 0 ? `, delta ${emo.map(([k, v]) => `${k} ${v > 0 ? '+' : ''}${v}`).join(' ')}` : '';
  const sleep = Number(ev.sleepinessDelta) !== 0 ? `, sleepiness ${Number(ev.sleepinessDelta) > 0 ? '+' : ''}${ev.sleepinessDelta}` : '';
  return `${ev.name} (id ${ev.id}, cron ${ev.cron}, probability ${Math.round(ev.probability * 100)}%, lasts ${ev.durationMinutes} min${delta}${sleep})`;
}

interface ValidateEventEntryResult {
  ok: boolean;
  error?: string;
  entry?: Partial<RandomEvent>;
}

/** Validate a single event entry (add requires name/text/cron; update allows partial fields). */
function validateEventEntry(raw: unknown, partial: boolean): ValidateEventEntryResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Entry must be an object' };
  }
  const e = raw as Record<string, unknown>;
  const problems: string[] = [];
  const entry: Partial<RandomEvent> = {};

  if (e.id !== undefined) {
    if (typeof e.id !== 'string' || e.id.trim() === '') problems.push('id must be a non-empty string');
    else if (RESERVED_EVENT_IDS.has(e.id.trim())) problems.push(`id "${e.id.trim()}" is reserved`);
    else entry.id = e.id.trim();
  }
  if (partial && !entry.id) return { ok: false, error: 'update/remove must provide an id' };

  if (e.name !== undefined) {
    const s = typeof e.name === 'string' ? e.name.trim() : '';
    if (s === '') problems.push('Event name must not be empty');
    else if ([...s].length > 50) problems.push('Event name must be at most 50 characters');
    else entry.name = s;
  } else if (!partial) problems.push('Missing event name');

  if (e.text !== undefined) {
    const s = typeof e.text === 'string' ? e.text : '';
    if ([...s].length > 200) problems.push('Event text must be at most 200 characters');
    else entry.text = s;
  } else if (!partial) problems.push('Missing event text');

  if (e.cron !== undefined) {
    if (typeof e.cron !== 'string' || parseCron(e.cron) === null) {
      problems.push('Invalid cron syntax (field order: minute hour weekday date month)');
    } else entry.cron = e.cron.trim();
  } else if (!partial) problems.push('Missing cron');

  const rangeField = (key: string, raw: unknown, lo: number, hi: number): number | null => {
    const n = Number(raw);
    if (typeof raw !== 'number' || !Number.isFinite(n) || n < lo || n > hi) {
      problems.push(`${key} must be a number in ${lo}..${hi}`);
      return null;
    }
    return n;
  };

  if (e.probability !== undefined && e.probability !== null) {
    const n = rangeField('probability', e.probability, 0, 1);
    if (n !== null) entry.probability = n;
  } else if (!partial) entry.probability = 0.5;

  if (e.cooldownDays !== undefined) {
    const n = rangeField('cooldownDays', e.cooldownDays, 0, 30);
    if (n !== null) entry.cooldownDays = n;
  } else if (!partial) entry.cooldownDays = 0;

  if (e.durationMinutes !== undefined) {
    const n = rangeField('durationMinutes', e.durationMinutes, 1, 1440);
    if (n !== null) entry.durationMinutes = n;
  } else if (!partial) entry.durationMinutes = 1440;

  if (e.exclusiveGroup !== undefined) {
    const s = typeof e.exclusiveGroup === 'string' ? e.exclusiveGroup.trim() : '';
    if ([...s].length > 50) problems.push('Exclusive group name must be at most 50 characters');
    else entry.exclusiveGroup = s;
  } else if (!partial) entry.exclusiveGroup = '';

  if (e.emotionDelta !== undefined && e.emotionDelta !== null) {
    if (typeof e.emotionDelta !== 'object' || Array.isArray(e.emotionDelta)) {
      problems.push('emotionDelta must be an object');
    } else {
      const entries = Object.entries(e.emotionDelta as Record<string, unknown>);
      if (entries.length > 3) problems.push('emotionDelta must have at most 3 emotions (same limit as psyche_feel)');
      for (const [k, v] of entries) {
        if (!(DELTA_IDS as readonly string[]).includes(k)) problems.push(`Unknown emotionDelta key "${k}"`);
        else if (typeof v !== 'number' || !Number.isFinite(v)) problems.push(`emotionDelta.${k} must be a number`);
        else if (v < -1 || v > 1) problems.push(`emotionDelta.${k} must be in -1..1`);
      }
    }
    if (problems.length === 0) entry.emotionDelta = sanitizeEmotionDelta(e.emotionDelta);
  } else if (!partial) entry.emotionDelta = {};

  if (e.sleepinessDelta !== undefined && e.sleepinessDelta !== null) {
    const n = rangeField('sleepinessDelta', e.sleepinessDelta, -100, 100);
    if (n !== null) entry.sleepinessDelta = n;
  } else if (!partial) entry.sleepinessDelta = 0;

  if (problems.length > 0) return { ok: false, error: problems.join('; ') };
  return { ok: true, entry };
}

/* ------------------------------------------------ Tool factory */

/** Common input parsing for a single add/update/remove. */
function parseEntryList(params: Record<string, unknown>): { entries: unknown[]; error?: string } {
  const raw = params.entries;
  if (!Array.isArray(raw) || raw.length === 0) return { entries: [], error: 'entries must be a non-empty array' };
  if (raw.length > MAX_TOOL_ENTRIES) return { entries: [], error: `At most ${MAX_TOOL_ENTRIES} entries per call` };
  return { entries: raw };
}

/** Validate a batch of schedule entries into clean records (invalid → error). */
function validateScheduleEntries(
  entries: unknown[],
  action: string,
  tz: string,
): { cleaned: Array<Record<string, unknown>>; error?: string } {
  const problems: string[] = [];
  const cleaned: Array<Record<string, unknown>> = [];
  for (const raw of entries) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      problems.push('Entry must be an object');
      continue;
    }
    if (action === 'remove') {
      const id = (raw as Record<string, unknown>).id;
      if (typeof id !== 'string' || id === '') {
        problems.push('Removing a schedule entry requires an id');
        continue;
      }
      cleaned.push({ id });
      continue;
    }
    const result = validateEntry(raw, action === 'update', { now: Date.now(), timezone: tz });
    if (!result.ok) {
      problems.push(result.error);
      continue;
    }
    cleaned.push(result.entry as unknown as Record<string, unknown>);
  }
  if (problems.length > 0) return { cleaned: [], error: problems.join('; ') };
  if (cleaned.length === 0) return { cleaned: [], error: 'No entries to process' };
  return { cleaned };
}

export function createTools(deps: ToolDeps, ctx: AgentContextLike): AnyTool[] {
  const { store, getConfig, setConfig, setSchedule, getLockedTemplateFields } = deps;

  /** Authorize and resolve the current agentId (no state read); null when not allowed. */
  function authorizedAgentId(): string | null {
    const decision = authorizeTool(ctx, getConfig());
    return decision.allowed && decision.agentId ? decision.agentId : null;
  }

  /** Resolve and validate the current agent (fail-closed): identity comes from the trusted toolContext at registration, not from model params. */
  async function agentFor(): Promise<{ state: AgentState; agentId: string } | null> {
    const agentId = authorizedAgentId();
    if (!agentId) return null;
    const state = await store.get(agentId);
    return { state, agentId };
  }

  /* ---------------------------- psyche_schedule_set */
  const scheduleSet: AnyTool = {
    name: 'psyche_schedule_set',
    description:
      "Manage routine entries (agent default; global = shared). date = one-off ≤1 year; weekday 1-7 = weekly; start>end crosses midnight. Each entry requires sleepinessRate (−1..1 per hour: negative → toward 0/awake, positive → toward 100/exhausted, 0 holds) applied while active; outside slots sleepiness holds. voiceGain/stickerGain (0..2, default 1) scale the voice/sticker send quotas while active. Emotions are never set by the schedule: they change only via psyche_feel and half-life decay.",
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'update', 'remove'], description: 'add / update / remove' },
        scope: { type: 'string', enum: ['agent', 'global'], description: 'agent (default) = this agent; global = shared master' },
        entries: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Required for update/remove' },
              title: { type: 'string', description: '1–100 chars' },
              weekday: { type: 'integer', minimum: 1, maximum: 7, description: '1=Mon…7=Sun; exclusive with date' },
              date: { type: 'string', description: 'YYYY-MM-DD; exclusive with weekday' },
              start: { type: 'string', description: 'HH:mm' },
              end: { type: 'string', description: 'HH:mm; start>end crosses midnight' },
              note: { type: 'string', description: 'Optional, ≤200 chars' },
              sleepinessRate: { type: 'number', minimum: -1, maximum: 1, description: 'Required signed rate /hour: negative → 0, positive → 100, 0 holds' },
              voiceGain: { type: 'number', minimum: 0, maximum: 2, description: 'Voice quota multiplier while active (0..2, default 1)' },
              stickerGain: { type: 'number', minimum: 0, maximum: 2, description: 'Sticker quota multiplier while active (0..2, default 1)' },
            },
            description: 'add requires title, start, end, sleepinessRate and one of weekday/date; update/remove need only id. Fields are checked by the tool schema and again at execution time.',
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
          return fail('action must be add, update or remove');
        }
        const { entries, error } = parseEntryList(params);
        if (error) return fail(error);

        const scope = params.scope === 'global' ? 'global' : 'agent';

        if (scope === 'global') {
          if (!authorizedAgentId()) return fail(NOT_WHITELISTED);
          const v = validateScheduleEntries(entries, action, cfg.timezone);
          if (v.error) return fail(v.error);
          const result = applySchedule(cfg.scheduleItems, action, v.cleaned);
          // Persist ONLY the global schedule (not the whole template).
          setSchedule(result.items);
          // If the admin pinned scheduleItems in openclaw.json, the in-memory write takes effect this
          // round but ensureTemplateReady re-applies the admin value on the next restart. Say so,
          // matching the ⚠ warning configSet already gives for locked template fields.
          const lockedNote = getLockedTemplateFields?.().has('scheduleItems')
            ? "; ⚠ scheduleItems is explicitly set in openclaw.json and this change will be overridden on the next restart (edit openclaw.json instead)"
            : '';
          const idNote = result.ids.length > 0 ? `; ids: ${result.ids.join(', ')}` : '';
          return ok(`Wrote the global schedule (shared by all agents, executed only because the user explicitly requested it): ${result.changed} changed${idNote}${result.errors.length > 0 ? `; ${result.errors.join('; ')}` : ''}${lockedNote}`);
        }

        // scope=agent: atomic read-modify-write (same per-agent lock as the hooks).
        const agentId = authorizedAgentId();
        if (!agentId) return fail(NOT_WHITELISTED);
        return store.mutate(agentId, (s) => {
          const tz = resolveAgentState(s, cfg).timezone;
          const v = validateScheduleEntries(entries, action, tz);
          if (v.error) return fail(v.error);
          const result = applySchedule(s.scheduleItems, action, v.cleaned);
          s.scheduleItems = result.items;
          // Schedule edits leave emotions untouched, so updatedAt stays (see module note).
          const problems2 = result.errors.length > 0 ? `; ${result.errors.join('; ')}` : '';
          const idNote = result.ids.length > 0 ? `; ids: ${result.ids.join(', ')}` : '';
          return ok(`Wrote this agent's schedule: ${result.changed} changed${idNote}${problems2}`);
        });
      } catch (error) {
        return fail(`Operation failed: ${(error as Error)?.message ?? String(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_schedule_query */
  const scheduleQuery: AnyTool = {
    name: 'psyche_schedule_query',
    description: "Inspect the routine schedule. Default = merged (global + agent); scope=agent or scope=global for one side. Ranges: today, tomorrow, week (default), all.",
    parameters: {
      type: 'object',
      properties: {
        range: { type: 'string', enum: ['today', 'tomorrow', 'week', 'all'], description: 'week (default) / today / tomorrow / all' },
        scope: { type: 'string', enum: ['agent', 'global'], description: 'agent only / global only; default = merged' },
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
          if (!authed) return fail(NOT_WHITELISTED);
          items = cfg.scheduleItems;
        } else {
          const agent = await agentFor();
          if (!agent) return fail(NOT_WHITELISTED);
          const own = agent.state.scheduleItems;
          items = scope === 'agent' ? own : [...cfg.scheduleItems, ...own];
          tz = resolveAgentState(agent.state, cfg).timezone;
        }
        // Query shows ids so the model can update/remove a specific entry; injection and /psyche do not.
        let summary = formatScheduleText(items, range, Date.now(), tz, true);
        if (summary.trim() === '') summary = 'No schedule entries at the moment.';
        return ok(summary);
      } catch (error) {
        return fail(`Query failed: ${(error as Error)?.message ?? String(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_event_set */
  const eventSet: AnyTool = {
    name: 'psyche_event_set',
    description: "Manage this agent's random events. cron is 5 fields in this exact order: minute hour WEEKDAY date month (1=Mon…7=Sun; note weekday comes BEFORE date — unlike common cron). AND semantics; *, lists, ranges, steps. At each matching minute, probability (0..1) rolls a hit; exclusiveGroup probabilities must total ≤1. On hit, emotionDelta applies once (≤3 emotions, same damping/calm-remainder rule as psyche_feel); sleepinessDelta applies directly; text shows until next roll or durationMinutes.",
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'update', 'remove'], description: 'add / update / remove' },
        entries: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Required for update/remove' },
              name: { type: 'string', description: '1–50 chars' },
              text: { type: 'string', description: '≤200 chars' },
              cron: { type: 'string', description: 'minute hour weekday date month' },
              probability: { type: 'number', minimum: 0, maximum: 1, description: 'Hit chance at matching minutes (0..1, default 0.5)' },
              cooldownDays: { type: 'number', minimum: 0, maximum: 30, description: '0..30 (default 0)' },
              durationMinutes: { type: 'number', minimum: 1, maximum: 1440, description: '1..1440 (default 1440); ends at next roll if sooner' },
              exclusiveGroup: { type: 'string', description: 'Group with total probability ≤1, ≤50 chars' },
              emotionDelta: {
                type: 'object',
                additionalProperties: false,
                maxProperties: 3,
                description: 'At most 3 non-calm emotions (same limit as psyche_feel), each −1..1 on hit; calm is the remainder, not a settable key.',
                properties: {
                  joy: { type: 'number', minimum: -1, maximum: 1 },
                  sadness: { type: 'number', minimum: -1, maximum: 1 },
                  anger: { type: 'number', minimum: -1, maximum: 1 },
                  fear: { type: 'number', minimum: -1, maximum: 1 },
                  disgust: { type: 'number', minimum: -1, maximum: 1 },
                  surprise: { type: 'number', minimum: -1, maximum: 1 },
                  contempt: { type: 'number', minimum: -1, maximum: 1 },
                },
              },
              sleepinessDelta: { type: 'number', minimum: -100, maximum: 100, description: 'One-shot change on hit; negative = more awake.' },
            },
            description: 'add requires name, text, cron; update/remove need only id. Fields are checked by the tool schema and again at execution time.'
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
          return fail('action must be add, update or remove');
        }
        const { entries, error } = parseEntryList(params);
        if (error) return fail(error);
        const agentId = authorizedAgentId();
        if (!agentId) return fail(NOT_WHITELISTED);

        // Atomic read-modify-write (same per-agent lock as the hooks).
        return store.mutate(agentId, (agent) => {
          const problems: string[] = [];
          const cleaned: Array<Partial<RandomEvent>> = [];
          for (const raw of entries) {
            if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
              problems.push('Entry must be an object');
              continue;
            }
            if (action === 'remove') {
              const id = (raw as Record<string, unknown>).id;
              if (typeof id !== 'string' || id === '') {
                problems.push('Removing an event requires an id');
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
          if (problems.length > 0) return fail(problems.join('; '));
          if (cleaned.length === 0) return fail('No entries to process');

          const current = resolveAgentState(agent, getConfig()).randomEvents;
          let items = current.slice();
          const done: RandomEvent[] = [];
          let removed = 0;
          for (const entry of cleaned) {
            if (action === 'add') {
              if (items.length >= 50) {
                problems.push('Event count already at the 50 limit');
                continue;
              }
              // add keeps an explicit caller-supplied id; otherwise generates one before sanitize so the entry is retained.
              const wantedId = entry.id ?? crypto.randomUUID();
              // Duplicate ids are rejected before sanitize. sanitizeEvents dedups only within the array
              // it is given, so a second event with an existing id survives this write and is dropped on
              // the next reload (first wins). This write reports the conflict and points to update.
              if (items.some((it) => it.id === wantedId)) {
                problems.push(`Event id "${wantedId}" already exists; use action=update to modify it or omit id to auto-generate a new one`);
                continue;
              }
              const item = sanitizeEvents([{ ...entry, id: wantedId }])[0];
              if (!item) {
                problems.push('Event invalid');
                continue;
              }
              items.push(item);
              done.push(item);
            } else if (action === 'update') {
              const index = items.findIndex((it) => it.id === entry.id);
              if (index === -1) {
                problems.push(`Event ${entry.id} not found`);
                continue;
              }
              const merged = sanitizeEvents([{ ...items[index], ...entry, id: items[index].id }])[0];
              if (!merged) {
                problems.push(`Event ${entry.id} invalid after merge`);
                continue;
              }
              items[index] = merged;
              done.push(merged);
            } else {
              const before = items.length;
              items = items.filter((it) => it.id !== entry.id);
              if (items.length === before) problems.push(`Event ${entry.id} not found`);
              else removed += 1;
            }
          }

          const group = validateEventGroups(items);
          if (group && group.ok === false) {
            return fail(group.error || 'Random event exclusive group probability sum exceeds 1');
          }

          agent.randomEvents = items;
          // Event-list edits leave emotions untouched, so updatedAt stays (see module note).

          const verb = action === 'add' ? 'Added' : action === 'update' ? 'Updated' : 'Removed';
          const lines: string[] = [];
          if (action === 'remove') lines.push(`${verb} ${removed} event(s)`);
          else if (done.length > 0) lines.push(`${verb} ${done.length} event(s): ${done.map(describeEvent).join('; ')}`);
          for (const p of problems) lines.push(p);
          if (lines.length === 0) lines.push('No changes were made');
          return ok(`Wrote this agent's random events: ${lines.join('; ')}`);
        });
      } catch (error) {
        return fail(`Operation failed: ${(error as Error)?.message ?? String(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_event_query */
  const eventQuery: AnyTool = {
    name: 'psyche_event_query',
    description: "Inspect this agent's random events and the on/off switch. cron: minute hour weekday date month; probability decides a hit at matching minutes.",
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_toolCallId, _params) {
      try {
        const agent = await agentFor();
        if (!agent) return fail(NOT_WHITELISTED);
        const resolved = resolveAgentState(agent.state, getConfig());
        const events = resolved.randomEvents;
        const lines = [`Random events ${resolved.randomEventsEnabled === true ? 'enabled' : 'disabled'}, ${events.length} total:`];
        for (const ev of events) lines.push(`- ${describeEvent(ev)}`);
        if (events.length === 0) lines.push('(No events yet.)');
        return ok(lines.join('\n'));
      } catch (error) {
        return fail(`Query failed: ${(error as Error)?.message ?? String(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_config_set */
  const configSet: AnyTool = {
    name: 'psyche_config_set',
    description: "Change settings. scope=agent (default) for this agent; scope=global for shared new-agent defaults. Patch keys: timezone, refreshMinutes (rounds the injected time label only, not update cadence), randomEventsEnabled, randomEvents, emotions, sleepinessCfg and disgustCfg (text/voice per character; sticker/other media per item; rates are 0..100 display points), sleepiness (current value, agent only), initialSleepiness (new-agent default, global only), voiceOutput (agent only), stickersOutput (agent only). Use psyche_feel for mood changes beyond the automatic disgust accrual, never for sleepiness; whitelist and injectionMode are user-managed in openclaw.json.",
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['agent', 'global'], description: 'agent (default) / global (shared new-agent defaults)' },
        patch: {
          type: 'object',
          additionalProperties: true,
          description: 'Keys: timezone, refreshMinutes, randomEventsEnabled, randomEvents, emotions, sleepinessCfg, disgustCfg, sleepiness, initialSleepiness, voiceOutput, stickersOutput; unknown keys reported',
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
          return fail('patch must be an object');
        }
        const scope = params.scope === 'global' ? 'global' : 'agent';
        const allowed = ['timezone', 'refreshMinutes', 'randomEventsEnabled', 'randomEvents', 'emotions', 'sleepinessCfg', 'disgustCfg', 'initialSleepiness', 'sleepiness', 'voiceOutput', 'stickersOutput'];
        const filtered: Record<string, unknown> = {};
        const ignored: string[] = [];
        for (const key of Object.keys(patch as Record<string, unknown>)) {
          if (allowed.includes(key)) filtered[key] = (patch as Record<string, unknown>)[key];
          else ignored.push(key);
        }
        if (Object.keys(filtered).length === 0) {
          return fail(ignored.length > 0 ? `No modifiable fields (unknown keys: ${ignored.join(', ')})` : 'patch must not be empty');
        }

        // Validate every writable scalar at the boundary. resolveConfig silently clamps/falls back,
        // so reject bad values here with the offending value and the expected type/range. Strict
        // types matter: Number(null)=0, Number([])=0 and Number(true)=1 would otherwise pass as valid.
        const invalid = (key: string, value: unknown, expected: string): string =>
          `Invalid ${key}: ${JSON.stringify(value)}; expected ${expected}`;
        const numberField = (key: string, value: unknown, lo: number, hi: number): string | null =>
          (typeof value === 'number' && Number.isFinite(value) && value >= lo && value <= hi)
            ? null : invalid(key, value, `a number in ${lo}..${hi}`);
        const boolField = (key: string, value: unknown): string | null =>
          typeof value === 'boolean' ? null : invalid(key, value, 'a boolean');

        for (const [key, [lo, hi]] of Object.entries({
          refreshMinutes: [1, 60], sleepiness: [0, 100], initialSleepiness: [0, 100],
        })) {
          if (!(key in filtered)) continue;
          const err = numberField(key, filtered[key], lo, hi);
          if (err) return fail(err);
        }
        for (const key of ['randomEventsEnabled', 'voiceOutput', 'stickersOutput']) {
          if (!(key in filtered)) continue;
          const err = boolField(key, filtered[key]);
          if (err) return fail(err);
        }
        if ('timezone' in filtered && !isValidTimezone(filtered.timezone)) {
          return fail(invalid('timezone', filtered.timezone, 'an IANA name such as Asia/Shanghai or UTC'));
        }
        if ('randomEvents' in filtered) {
          const events = filtered.randomEvents;
          if (!Array.isArray(events)) {
            return fail(invalid('randomEvents', events, 'an array of events; use psyche_event_set to edit events'));
          }
          if (events.length > MAX_TOOL_ENTRIES) {
            return fail(invalid('randomEvents', `${events.length} entries`, `at most ${MAX_TOOL_ENTRIES} events`));
          }
          // Full-array write: validate every entry with the same strict rules as psyche_event_set,
          // then write the sanitized result. Otherwise resolveConfig's lenient sanitizeEvents would
          // silently repair a bad cron into "* * * * *" (every minute) instead of rejecting it.
          const problems: string[] = [];
          const withIds = ensureEventIds(events);
          const cleaned: RandomEvent[] = [];
          const ids = new Set<string>();
          for (const [i, raw] of withIds.entries()) {
            const v = validateEventEntry(raw, false);
            if (!v.ok) { problems.push(`randomEvents[${i}]: ${v.error}`); continue; }
            const id = v.entry?.id as string;
            if (ids.has(id)) { problems.push(`randomEvents[${i}]: duplicate id "${id}"`); continue; }
            ids.add(id);
            const item = sanitizeEvents([v.entry])[0];
            if (!item) { problems.push(`randomEvents[${i}]: invalid after sanitize`); continue; }
            cleaned.push(item);
          }
          if (problems.length > 0) return fail(problems.join('; '));
          const groups = validateEventGroups(cleaned);
          if (groups) return fail(groups.error || 'Random event exclusive group probability sum exceeds 1');
          filtered.randomEvents = cleaned;
        }
        if ('sleepinessCfg' in filtered) {
          const sc = filtered.sleepinessCfg;
          if (!sc || typeof sc !== 'object' || Array.isArray(sc)) {
            return fail(invalid('sleepinessCfg', sc, 'an object with drainPerReplyChar, voiceDrainPerChar (0..1) and stickerDrainPerItem, mediaDrainPerItem (0..20)'));
          }
          for (const [key, hi] of [
            ['drainPerReplyChar', 1], ['voiceDrainPerChar', 1],
            ['stickerDrainPerItem', 20], ['mediaDrainPerItem', 20],
          ] as const) {
            if (key in sc) {
              const err = numberField(`sleepinessCfg.${key}`, (sc as Record<string, unknown>)[key], 0, hi);
              if (err) return fail(err);
            }
          }
        }
        if ('disgustCfg' in filtered) {
          const dc = filtered.disgustCfg;
          if (!dc || typeof dc !== 'object' || Array.isArray(dc)) {
            return fail(invalid('disgustCfg', dc, 'an object with textPerChar, voicePerChar (0..1) and stickerPerItem, mediaPerItem (0..20) display points'));
          }
          for (const [key, hi] of [
            ['textPerChar', 1], ['voicePerChar', 1],
            ['stickerPerItem', 20], ['mediaPerItem', 20],
          ] as const) {
            if (key in dc) {
              const err = numberField(`disgustCfg.${key}`, (dc as Record<string, unknown>)[key], 0, hi);
              if (err) return fail(err);
            }
          }
        }
        if ('emotions' in filtered) {
          const em = filtered.emotions;
          if (!em || typeof em !== 'object' || Array.isArray(em)) {
            return fail(invalid('emotions', em, 'an object with a categories array'));
          }
          if ('categories' in em) {
            const cats = (em as Record<string, unknown>).categories;
            if (!Array.isArray(cats)) return fail(invalid('emotions.categories', cats, 'an array'));
            const seenIds = new Set<string>();
            for (const cat of cats) {
              if (!cat || typeof cat !== 'object' || Array.isArray(cat)) {
                return fail(invalid('emotions.categories[]', cat, 'an object with a known id'));
              }
              const c = cat as Record<string, unknown>;
              if (typeof c.id !== 'string' || !(EMOTION_IDS as readonly string[]).includes(c.id)) {
                return fail(invalid('emotions.categories[].id', c.id, `one of ${EMOTION_IDS.join(', ')}`));
              }
              if (seenIds.has(c.id)) return fail(invalid('emotions.categories[].id', c.id, 'unique ids'));
              seenIds.add(c.id);
              if (c.id === 'calm') {
                if (c.halfLifeHours !== undefined && c.halfLifeHours !== null) {
                  return fail(invalid('emotions.categories[calm].halfLifeHours', c.halfLifeHours, 'absent or null (calm has no half-life)'));
                }
                continue;
              }
              if (c.halfLifeHours === undefined || c.halfLifeHours === null) continue;
              const err = numberField(`emotions.categories[${c.id}].halfLifeHours`, c.halfLifeHours, 0.1, 720);
              if (err) return fail(err);
            }
          }
        }

        const resolvedPatch: Record<string, unknown> = { ...filtered };

        // scope=global: write the global template (defaults for new agents).
        if (scope === 'global') {
          if (!authorizedAgentId()) return fail(NOT_WHITELISTED);
          const templatePatch: Record<string, unknown> = { ...resolvedPatch };
          // Partial emotions override: inherit the current template categories when categories is missing,
          // so a partial patch doesn't accidentally fall back to the built-in default categories.
          if (templatePatch.emotions && typeof templatePatch.emotions === 'object' && !Array.isArray(templatePatch.emotions)) {
            templatePatch.emotions = { ...cfg.emotions, ...(templatePatch.emotions as Record<string, unknown>) };
          }
          // Partial sleepinessCfg override: inherit the current template's sleepiness config so a partial
          // patch doesn't reset drainPerReplyChar.
          if (templatePatch.sleepinessCfg && typeof templatePatch.sleepinessCfg === 'object' && !Array.isArray(templatePatch.sleepinessCfg)) {
            templatePatch.sleepinessCfg = mergeRateCfgPatch(cfg.sleepinessCfg, templatePatch.sleepinessCfg);
          }
          if (templatePatch.disgustCfg && typeof templatePatch.disgustCfg === 'object' && !Array.isArray(templatePatch.disgustCfg)) {
            templatePatch.disgustCfg = mergeRateCfgPatch(cfg.disgustCfg, templatePatch.disgustCfg);
          }
          // Agent-only fields never enter the template (sleepiness=set current sleepiness now; voiceOutput/stickersOutput=this agent's switches).
          const agentOnly = ['sleepiness', 'voiceOutput', 'stickersOutput'];
          const skipped = agentOnly.filter((k) => { const has = k in templatePatch; if (has) delete templatePatch[k]; return has; });
          const updated = Object.keys(filtered).filter((k) => !agentOnly.includes(k));
          // Skip the resolve+save entirely when every requested key is agent-only (nothing to write).
          if (updated.length > 0) {
            const next = resolveConfig({ ...cfg, ...templatePatch });
            setConfig(next);
          }
          const skippedNote = skipped.length > 0 ? `; the following only apply to the current agent (use scope=agent instead): ${skipped.join(', ')}` : '';
          const ignoredNote = ignored.length > 0 ? `; ignored unknown keys: ${ignored.join(', ')}` : '';
          // Warn about fields the admin locked in openclaw.json: this edit will be overridden on next load.
          const locked = updated.filter((k) => getLockedTemplateFields?.().has(k));
          const lockedNote = locked.length > 0 ? `; ⚠ ${locked.join(', ')} is explicitly set in openclaw.json and this tool's change will be overridden (edit openclaw.json instead)` : '';
          return ok(`Updated the global template (new agent initial values): ${updated.join(', ') || '(none)'}${skippedNote}${ignoredNote}${lockedNote}`);
        }

        // scope=agent (default): write the current agent's own settings (read-modify-write under the per-agent lock).
        const agentId = authorizedAgentId();
        if (!agentId) return fail(NOT_WHITELISTED);
        return store.mutate(agentId, (st) => {
          // Partial emotions override must inherit the AGENT's current categories (not the global
          // template), so a partial patch doesn't reset agent-level custom categories back to global.
          if (resolvedPatch.emotions && typeof resolvedPatch.emotions === 'object' && !Array.isArray(resolvedPatch.emotions)) {
            resolvedPatch.emotions = {
              categories: resolveAgentState(st, cfg).emotionCategories,
              ...(resolvedPatch.emotions as Record<string, unknown>),
            };
          }
          // Partial sleepinessCfg override must inherit the AGENT's current effective sleepiness config
          // (not the global template), so a partial patch doesn't reset drainPerReplyChar.
          if (resolvedPatch.sleepinessCfg && typeof resolvedPatch.sleepinessCfg === 'object' && !Array.isArray(resolvedPatch.sleepinessCfg)) {
            resolvedPatch.sleepinessCfg = mergeRateCfgPatch(
              resolveAgentState(st, cfg).sleepinessCfg,
              resolvedPatch.sleepinessCfg,
            );
          }
          if (resolvedPatch.disgustCfg && typeof resolvedPatch.disgustCfg === 'object' && !Array.isArray(resolvedPatch.disgustCfg)) {
            resolvedPatch.disgustCfg = mergeRateCfgPatch(
              resolveAgentState(st, cfg).disgustCfg,
              resolvedPatch.disgustCfg,
            );
          }
          const next = resolveConfig({ ...cfg, ...resolvedPatch });
          const changed: string[] = [];
          if ('timezone' in filtered) { st.timezone = next.timezone; changed.push('timezone'); }
          if ('refreshMinutes' in filtered) { st.refreshMinutes = next.refreshMinutes; changed.push('refreshMinutes'); }
          if ('randomEventsEnabled' in filtered) { st.randomEventsEnabled = next.randomEventsEnabled; changed.push('randomEventsEnabled'); }
          if ('randomEvents' in filtered) { st.randomEvents = next.randomEvents; changed.push('randomEvents'); }
          if ('emotions' in filtered) {
            st.emotionCategories = next.emotions.categories.map((c) => ({ ...c }));
            changed.push('emotions');
          }
          if ('sleepinessCfg' in filtered) { st.sleepinessCfg = next.sleepinessCfg; changed.push('sleepinessCfg'); }
          if ('disgustCfg' in filtered) { st.disgustCfg = next.disgustCfg; changed.push('disgustCfg'); }
          // sleepiness is the current value (scope=agent); initialSleepiness is a template-only field.
          // Range already checked above, so no re-clamp here.
          if ('sleepiness' in filtered) {
            st.sleepiness = Number(filtered.sleepiness);
            st.sleepinessAt = Date.now();
            changed.push('sleepiness');
          }
          const templateOnlyNote = 'initialSleepiness' in filtered ? 'initialSleepiness only applies to scope=global; ignored' : '';
          if ('voiceOutput' in filtered) { st.voiceOutput = next.voiceOutput; changed.push('voiceOutput'); }
          if ('stickersOutput' in filtered) { st.stickersOutput = next.stickersOutput; changed.push('stickersOutput'); }
          // Config edits leave emotions untouched, so updatedAt stays (see module note).
          return ok(`Updated this agent's config: ${changed.join(', ')}${ignored.length > 0 ? `; ignored unknown keys: ${ignored.join(', ')}` : ''}${templateOnlyNote !== '' ? `; ${templateOnlyNote}` : ''}`);
        });
      } catch (error) {
        return fail(`Invalid config: ${(error as Error)?.message ?? String(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_config_query */
  const configQuery: AnyTool = {
    name: 'psyche_config_query',
    description: "Inspect current settings: timezone, refresh interval, injection mode, per-emotion half-lives, mood model, disgust accrual, sleepiness sources, random events, voice/sticker output and whitelist entries.",
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_toolCallId, _params) {
      try {
        const cfg = getConfig();
        const agent = await agentFor();
        if (!agent) return fail(NOT_WHITELISTED);
        const st = resolveAgentState(agent.state, cfg);
        const halfLives = st.emotionCategories
          .filter((c) => c.id !== 'calm')
          .map((c) => `${c.id} ${c.halfLifeHours === null ? 'n/a' : `${c.halfLifeHours}h`}`)
          .join(', ');
        const lines = [
          `Timezone: ${st.timezone}; refresh interval: ${st.refreshMinutes} min (rounds the injected time label only, not the update cadence)`,
          `Injection mode: ${cfg.injectionMode} (${INJECTION_LIMITS[cfg.injectionMode]} chars; set in openclaw.json, agents cannot change it)`,
          `Emotion half-lives (7 non-calm emotions): ${halfLives}`,
          `Calm: remainder share = 1 − sum(other 7); no half-life, not configurable and never set via psyche_feel`,
          `Emotion state: instant changes are reported by you via psyche_feel (≤3 non-calm emotions/call); the schedule never sets emotions — between changes each decays by its own half-life`,
          `Emotion accrual: disgust (aversion/annoyance) +${st.disgustCfg.textPerChar}% per text char; +${st.disgustCfg.voicePerChar}% per voice char; +${st.disgustCfg.stickerPerItem}% per sticker; +${st.disgustCfg.mediaPerItem}% per other media item (saturating transfer from calm; not re-reported via psyche_feel)`,
          `Sleepiness: text +${st.sleepinessCfg.drainPerReplyChar}/char; voice +${st.sleepinessCfg.voiceDrainPerChar}/char; sticker +${st.sleepinessCfg.stickerDrainPerItem}/item; other media +${st.sleepinessCfg.mediaDrainPerItem}/item; each slot's sleepinessRate drives it toward 100 (+)/0 (−) while active`,
          `Random events: ${st.randomEventsEnabled ? 'on' : 'off'}, ${st.randomEvents.length} total`,
          `Voice output: ${st.voiceOutput ? 'on' : 'off'}`,
          `Sticker output: ${st.stickersOutput ? 'on' : 'off'}`,
        ];
        const wl = cfg.allSessions ? 'all agents' : cfg.whitelist.length > 0 ? cfg.whitelist.join(', ') : 'none';
        lines.push(`Whitelist: ${wl} (editable only in openclaw.json)`);
        return ok(lines.join('\n'));
      } catch (error) {
        return fail(`Query failed: ${(error as Error)?.message ?? String(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_state_reset */
  const stateReset: AnyTool = {
    name: 'psyche_state_reset',
    description:
      "Reset this agent's state to template defaults. scope=all (default), or one of emotions, sleepiness, schedule, events (runtime effects/cooldowns), config (overrides).",
    parameters: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['all', 'emotions', 'sleepiness', 'schedule', 'events', 'config'],
          description: 'all (default) / emotions / sleepiness / schedule / events / config',
        },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      try {
        const cfg = getConfig();
        const agentId = authorizedAgentId();
        if (!agentId) return fail(NOT_WHITELISTED);
        const scope = ['all', 'emotions', 'sleepiness', 'schedule', 'events', 'config'].includes(String(params.scope))
          ? String(params.scope)
          : 'all';

        // Atomic read-modify-write (same per-agent lock as the hooks).
        return store.withAgentLock(agentId, async () => {
          const st = await store.get(agentId);
          const fresh = defaultAgentState(agentId, cfg);
          if (scope === 'all') {
            await store.set(agentId, fresh);
            return ok("Reset this agent's full state to template initial values (emotions/sleepiness/schedule/events/config all restored).");
          }

          const now = Date.now();
          const label: Record<string, string> = { emotions: 'Emotions', sleepiness: 'Sleepiness', schedule: 'Schedule', events: 'Random events', config: 'Config' };
          if (scope === 'emotions') {
            st.emotions = fresh.emotions;
            // Emotions were reset to a brand-new distribution, so the decay clock starts fresh here.
            st.updatedAt = now;
          } else if (scope === 'sleepiness') {
            st.sleepiness = fresh.sleepiness;
            st.sleepinessAt = fresh.sleepinessAt;
          } else if (scope === 'schedule') {
            st.scheduleItems = fresh.scheduleItems;
          } else if (scope === 'events') {
            st.activeEffects = [];
            st.eventLastHit = {};
            st.eventLastMinute = {};
          } else if (scope === 'config') {
            // Deleting config override fields reverts them to unset (reads fall back to the global config).
            delete st.timezone;
            delete st.refreshMinutes;
            delete st.emotionCategories;
            delete st.sleepinessCfg;
            delete st.randomEvents;
            delete st.randomEventsEnabled;
            delete st.voiceOutput;
            delete st.stickersOutput;
          }
          // Only the emotions scope resets updatedAt above; the other scopes leave it (see module note).
          await store.set(agentId, st);
          return ok(`Reset this agent's ${label[scope]} to template initial values.`);
        });
      } catch (error) {
        return fail(`Reset failed: ${(error as Error)?.message ?? String(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_feel */
  const feel: AnyTool = {
    name: 'psyche_feel',
    description:
      "Report a real instant mood change. Call in the same turn as the change, alongside other tools. deltas: only changed non-calm emotions (≤3 keys, −1..1, + = stronger); calm is the remainder, not a settable key. Small changes get a smooth boost and a full ±1 delta keeps full strength; applied now. When one emotion rises, ease its opposite too (more joy, less anger or sadness) — the ≤3 keys can cover both sides. Disgust covers both aversion and annoyance. It also accrues automatically from output; don't re-report that part here.",
    parameters: {
      type: 'object',
      properties: {
        deltas: {
          type: 'object',
          additionalProperties: false,
          maxProperties: 3,
          description: 'Changed non-calm emotions only, each −1..1 (+ = stronger); at most 3 keys.',
          properties: {
            joy: { type: 'number', minimum: -1, maximum: 1 },
            sadness: { type: 'number', minimum: -1, maximum: 1 },
            anger: { type: 'number', minimum: -1, maximum: 1 },
            fear: { type: 'number', minimum: -1, maximum: 1 },
            disgust: { type: 'number', minimum: -1, maximum: 1 },
            surprise: { type: 'number', minimum: -1, maximum: 1 },
            contempt: { type: 'number', minimum: -1, maximum: 1 },
          },
        },
      },
      required: ['deltas'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      try {
        const agentId = authorizedAgentId();
        if (!agentId) return fail(NOT_WHITELISTED);
        const deltas = params.deltas;
        if (!deltas || typeof deltas !== 'object' || Array.isArray(deltas)) {
          return fail('Provide deltas as an object of changed emotions');
        }
        const keys = Object.entries(deltas as Record<string, unknown>)
          .filter(([k, v]) => k !== 'calm' && v !== undefined && v !== null && Number.isFinite(Number(v)) && Number(v) !== 0);
        if (keys.length === 0) return fail('Provide at least one non-zero emotion delta');

        return store.withAgentLock(agentId, async () => {
          const st = await store.get(agentId);
          const now = Date.now();
          const cfg = getConfig();
          const resolved = resolveAgentState(st, cfg);
          // Settle emotions to now by half-life decay before applying the instant deltas, so no
          // elapsed time is lost and the change is immediate.
          const settled = advanceEmotionState(
            resolved.emotionCategories, st.emotions, st.updatedAt, now,
          );
          const result = applyMoodDeltas(settled, deltas, 3);
          // One-shot contrast update after the reported deltas, so the persisted state and every
          // later view agree and a near-tie never survives a psyche_feel write.
          const sharpened = sharpenEmotions(result.values);
          st.emotions = sharpened;
          st.updatedAt = laterTimestamp(now, st.updatedAt);
          const shown = displayShares(sharpened);
          const parts = Object.entries(shown)
            .filter(([k, v]) => k !== 'calm' && Number(v) !== 0)
            .map(([k, v]) => `${k} ${Math.round(Number(v) * 100)}%`);
          const note = `Self-reported: ${parts.join(', ') || '(no change)'}${result.ignored > 0 ? ` (${result.ignored} emotion(s) ignored, limit 3)` : ''}`;
          await store.set(agentId, st);
          return ok(`Recorded your inner state: ${result.applied} emotion(s) changed. ${note}`);
        });
      } catch (error) {
        return fail(`Could not record inner state: ${(error as Error)?.message ?? String(error)}`);
      }
    },
  };

  return [scheduleSet, scheduleQuery, eventSet, eventQuery, configSet, configQuery, stateReset, feel];
}
