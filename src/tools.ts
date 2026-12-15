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
  sanitizeEvents, validateEventGroups, parseCron, RESERVED_EVENT_IDS, sanitizeEmotionDelta, type RandomEvent,
} from './events.js';
import { resolveConfig, type ResolvedConfig } from './config.js';
import { advanceSleepiness, sanitizeSleepinessRate } from './energy.js';
import { advanceEmotions } from './emotions.js';
import { defaultAgentState, resolveAgentState, sanitizeGrowth } from './state.js';
import type { AgentState } from './types.js';
import type { AgentStateStore } from './state-store.js';
import { authorizeTool, type AgentContextLike } from './whitelist.js';

const MAX_TOOL_ENTRIES = 50;

/**
 * Merge a partial sleepinessCfg patch onto the current effective value. SleepinessCfg holds only
 * drainPerReplyChar (the drift rate lives on state), so a scalar merge suffices.
 */
function mergeSleepinessCfgPatch(current: unknown, patch: unknown): Record<string, unknown> {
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
  const emo = Object.entries(ev.emotionDelta ?? {}).filter(([, v]) => typeof v === 'number' && v !== 0);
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

  if (e.probability !== undefined && e.probability !== null) {
    const n = Number(e.probability);
    if (!Number.isFinite(n)) problems.push('probability must be a number');
    else entry.probability = clamp(n, 0, 1);
  } else if (!partial) entry.probability = 0.5;

  if (e.cooldownDays !== undefined) {
    const n = Number(e.cooldownDays);
    if (!Number.isFinite(n)) problems.push('cooldownDays must be a number');
    else entry.cooldownDays = clamp(n, 0, 30);
  } else if (!partial) entry.cooldownDays = 0;

  if (e.durationMinutes !== undefined) {
    const n = Number(e.durationMinutes);
    if (!Number.isFinite(n)) problems.push('durationMinutes must be a number');
    else entry.durationMinutes = clamp(n, 1, 1440);
  } else if (!partial) entry.durationMinutes = 1440;

  if (e.exclusiveGroup !== undefined) {
    const s = typeof e.exclusiveGroup === 'string' ? e.exclusiveGroup.trim() : '';
    if ([...s].length > 50) problems.push('Exclusive group name must be at most 50 characters');
    else entry.exclusiveGroup = s;
  } else if (!partial) entry.exclusiveGroup = '';

  if (e.emotionDelta !== undefined && e.emotionDelta !== null) {
    if (typeof e.emotionDelta !== 'object' || Array.isArray(e.emotionDelta)) problems.push('emotionDelta must be an object');
    else for (const [k, v] of Object.entries(e.emotionDelta as Record<string, unknown>)) {
      if (!['joy', 'sadness', 'anger', 'fear', 'disgust', 'surprise', 'contempt'].includes(k)) problems.push(`Unknown emotionDelta key "${k}"`);
      else if (!Number.isFinite(Number(v))) problems.push(`emotionDelta.${k} must be a number`);
    }
    if (problems.length === 0) entry.emotionDelta = sanitizeEmotionDelta(e.emotionDelta);
  } else if (!partial) entry.emotionDelta = {};

  if (e.sleepinessDelta !== undefined && e.sleepinessDelta !== null) {
    const n = Number(e.sleepinessDelta);
    if (!Number.isFinite(n)) problems.push('sleepinessDelta must be a number');
    else entry.sleepinessDelta = clamp(n, -100, 100);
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
      "Add, modify or remove schedule entries (routine). By default (scope=agent) only the current agent's own schedule is changed; scope=global modifies the global master schedule shared by all agents. date supports any date from today to one year ahead, and multiple entries can be added in one batch; weekday 1-7 means a weekly recurrence. An entry with start>end crosses midnight (the end is the next day). Schedule entries are routine context only — the agent reports its own mood and energy through psyche_feel, not derived from any schedule type.",
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'update', 'remove'], description: 'Operation type' },
        scope: { type: 'string', enum: ['agent', 'global'], description: "agent=this agent's own schedule (default); global=the global master schedule shared by all agents" },
        entries: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Required for update/remove' },
              title: { type: 'string', description: 'Item title, 1-100 characters' },
              weekday: { type: 'integer', minimum: 1, maximum: 7, description: 'Weekday, 1=Monday…7=Sunday, mutually exclusive with date' },
              date: { type: 'string', description: 'Date YYYY-MM-DD, mutually exclusive with weekday' },
              start: { type: 'string', description: 'Start time HH:mm' },
              end: { type: 'string', description: 'End time HH:mm (start>end means the entry crosses midnight)' },
              note: { type: 'string', description: 'Note, optional' },
            },
            required: ['title', 'start', 'end'],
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
          if (!authorizedAgentId()) return fail('Cannot determine the current agent, please retry');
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
          return ok(`Wrote the global schedule (shared by all agents, executed only because the user explicitly requested it): ${result.changed} changed${result.errors.length > 0 ? `; ${result.errors.join('; ')}` : ''}${lockedNote}`);
        }

        // scope=agent: atomic read-modify-write (same per-agent lock as the hooks).
        const agentId = authorizedAgentId();
        if (!agentId) return fail('Cannot determine the current agent, please retry');
        return store.mutate(agentId, (s) => {
          const tz = resolveAgentState(s, cfg).timezone;
          const v = validateScheduleEntries(entries, action, tz);
          if (v.error) return fail(v.error);
          const result = applySchedule(s.scheduleItems, action, v.cleaned);
          s.scheduleItems = result.items;
          // Do NOT touch updatedAt: it is the emotion-decay clock (advanced only by advanceEmotions).
          // A schedule edit does not change emotions, so resetting it here would swallow the decay
          // accumulated since the last advance without ever applying it.
          const problems2 = result.errors.length > 0 ? `; ${result.errors.join('; ')}` : '';
          return ok(`Wrote this agent's schedule: ${result.changed} changed${problems2}`);
        });
      } catch (error) {
        return fail(`Operation failed: ${(error as Error)?.message ?? String(error)}`);
      }
    },
  };

  /* ---------------------------- psyche_schedule_query */
  const scheduleQuery: AnyTool = {
    name: 'psyche_schedule_query',
    description: "Query the schedule (routine). Default returns the merged view (global master schedule + this agent's own schedule); scope=agent queries only this agent's schedule; scope=global queries only the global master schedule. You can view today, tomorrow, this week, or all.",
    parameters: {
      type: 'object',
      properties: {
        range: { type: 'string', enum: ['today', 'tomorrow', 'week', 'all'], description: 'Query range, default week' },
        scope: { type: 'string', enum: ['agent', 'global'], description: 'agent=this agent only; global=global only; default=merged view' },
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
          if (!authed) return fail('Cannot determine the current agent, please retry');
          items = cfg.scheduleItems;
        } else {
          const agent = await agentFor();
          if (!agent) return fail('Cannot determine the current agent, please retry');
          const own = agent.state.scheduleItems;
          items = scope === 'agent' ? own : [...cfg.scheduleItems, ...own];
          tz = resolveAgentState(agent.state, cfg).timezone;
        }
        let summary = formatScheduleText(items, range, Date.now(), tz);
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
    description: "Add, modify or remove this agent's random events (scheduled mood events). The cron field order is \"minute hour weekday date month\" (weekday 1=Monday…7=Sunday, fields use AND semantics, weekday and date/month can only be set on one side; supports *, single values, comma lists, ranges and steps); cron decides when to roll the dice, probability (0..1) decides whether it happens at that minute, and the probabilities of events in the same exclusive group must not sum above 1. On a hit, emotionDelta and sleepinessDelta are applied directly to the agent's emotion distribution and sleepiness (one-shot), and the event text is injected until the next roll (capped by durationMinutes).",
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'update', 'remove'], description: 'Operation type' },
        entries: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Required for update/remove' },
              name: { type: 'string', description: 'Event name, 1-50 characters' },
              text: { type: 'string', description: 'Event text, ≤200 characters' },
              cron: { type: 'string', description: 'Cron expression, field order: minute hour weekday date month' },
              probability: { type: 'number', description: 'Probability at the matching minute 0..1, default 0.5' },
              cooldownDays: { type: 'number', description: 'Cooldown days 0..30, default 0' },
              durationMinutes: { type: 'number', description: 'Max lifetime (minutes) 1..1440, default 1440 (one day); the effect actually ends at the next roll if sooner' },
              exclusiveGroup: { type: 'string', description: 'Exclusive group name (group probability sum ≤1), ≤50 characters' },
              emotionDelta: {
                type: 'object',
                additionalProperties: false,
                description: 'One-shot additive changes applied on hit to the 7 non-calm emotions (each -1..1); omitted keys unchanged. calm is the remainder.',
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
              sleepinessDelta: { type: 'number', minimum: -100, maximum: 100, description: 'One-shot sleepiness change applied on hit (-100..100, negative = more awake); 0 = none' },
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
          return fail('action must be add, update or remove');
        }
        const { entries, error } = parseEntryList(params);
        if (error) return fail(error);
        const agentId = authorizedAgentId();
        if (!agentId) return fail('Cannot determine the current agent, please retry');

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
              // add keeps an explicit caller-supplied id; otherwise auto-generates one BEFORE sanitize so an
              // entry without an id is kept (sanitizeEvents drops id-less entries) instead of producing "Event invalid".
              const wantedId = entry.id ?? crypto.randomUUID();
              // Reject a duplicate id up front. sanitizeEvents only dedups WITHIN the array it is given,
              // so pushing a second event with an existing id would leave a duplicate in `items`: this call
              // would report success, but sanitizeAgentState on the next reload dedups by id (first wins) and
              // silently drops the newly added event. Fail loudly instead, and point to update.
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
          // Do NOT touch updatedAt: it is the emotion-decay clock (advanced only by advanceEmotions).
          // An event-list edit does not change emotions, so resetting it here would swallow the decay
          // accumulated since the last advance without ever applying it.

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
    description: "View this agent's configured random events (scheduled mood events) and the random-events switch state. The cron field order is \"minute hour weekday date month\"; cron decides when to roll the dice, probability decides whether it happens at that minute.",
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_toolCallId, _params) {
      try {
        const agent = await agentFor();
        if (!agent) return fail('Cannot determine the current agent, please retry');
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
    description: "Modify your own psychological-state settings. By default (scope=agent) only the current agent's own settings are changed; scope=template writes the global template (used as defaults for new agents). Modifiable: timezone, budgetChars injection budget, refreshMinutes time-label rounding granularity, randomEventsEnabled random-events switch, randomEvents random-events list (each event can carry emotionDelta/sleepinessDelta applied on hit), emotions emotion categories (fixed English display names — not customizable — plus a decay half-life per id; a new agent always starts fully calm), sleepinessCfg sleepiness drain (drainPerReplyChar per reply char; the per-hour rate is reported via psyche_feel), sleepiness current sleepiness (scope=agent only, immediately sets the current sleepiness to a value in 0..100), initialSleepiness initial sleepiness (scope=template only, used as the new-agent initial sleepiness), voiceOutput voice-output switch (scope=agent only; when on, each turn derives a deterministic voice-tendency score 0..100 from mood/sleepiness and injects a hint with a length expectation that grows as you are more rested and shrinks as you are tired; for agents with a TTS model; a tendency score, not a sampled probability or a speak/stay-silent command). To report how you feel, use psyche_feel: it sets the per-hour emotion activation rates and sleepiness rate together, and those values persist until you report again. The agent whitelist can only be managed by the user in openclaw.json and cannot be modified by this tool.",
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['agent', 'template'], description: "agent=write the current agent's own settings (default); template=write the global template (new-agent defaults)" },
        patch: {
          type: 'object',
          additionalProperties: true,
          description: 'Config fields to modify (timezone/budgetChars/refreshMinutes/randomEventsEnabled/randomEvents/emotions/sleepinessCfg/initialSleepiness/sleepiness/voiceOutput; unknown keys are ignored and reported in the result)',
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
        const scope = params.scope === 'template' ? 'template' : 'agent';
        const allowed = ['timezone', 'budgetChars', 'refreshMinutes', 'randomEventsEnabled', 'randomEvents', 'emotions', 'sleepinessCfg', 'initialSleepiness', 'sleepiness', 'voiceOutput'];
        const filtered: Record<string, unknown> = {};
        const ignored: string[] = [];
        for (const key of Object.keys(patch as Record<string, unknown>)) {
          if (allowed.includes(key)) filtered[key] = (patch as Record<string, unknown>)[key];
          else ignored.push(key);
        }
        if (Object.keys(filtered).length === 0) {
          return fail(ignored.length > 0 ? `No modifiable fields (unknown keys: ${ignored.join(', ')})` : 'patch must not be empty');
        }

        const resolvedPatch: Record<string, unknown> = { ...filtered };

        // scope=template: write the global template (defaults for new agents).
        if (scope === 'template') {
          if (!authorizedAgentId()) return fail('Cannot determine the current agent, please retry');
          const templatePatch: Record<string, unknown> = { ...resolvedPatch };
          // Partial emotions override: inherit the current template categories when categories is missing,
          // so a partial patch doesn't accidentally fall back to the built-in default categories.
          if (templatePatch.emotions && typeof templatePatch.emotions === 'object' && !Array.isArray(templatePatch.emotions)) {
            templatePatch.emotions = { ...cfg.emotions, ...(templatePatch.emotions as Record<string, unknown>) };
          }
          // Partial sleepinessCfg override: inherit the current template's sleepiness config so a partial
          // patch doesn't reset drainPerReplyChar.
          if (templatePatch.sleepinessCfg && typeof templatePatch.sleepinessCfg === 'object' && !Array.isArray(templatePatch.sleepinessCfg)) {
            templatePatch.sleepinessCfg = mergeSleepinessCfgPatch(cfg.sleepinessCfg, templatePatch.sleepinessCfg);
          }
          // Agent-only fields never enter the template (sleepiness=set current sleepiness now; voiceOutput=this agent's voice switch).
          const agentOnly = ['sleepiness', 'voiceOutput'];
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
        if (!agentId) return fail('Cannot determine the current agent, please retry');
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
            resolvedPatch.sleepinessCfg = mergeSleepinessCfgPatch(
              resolveAgentState(st, cfg).sleepinessCfg,
              resolvedPatch.sleepinessCfg,
            );
          }
          const next = resolveConfig({ ...cfg, ...resolvedPatch });
          const changed: string[] = [];
          if ('timezone' in filtered) { st.timezone = next.timezone; changed.push('timezone'); }
          if ('budgetChars' in filtered) { st.budgetChars = next.budgetChars; changed.push('budgetChars'); }
          if ('refreshMinutes' in filtered) { st.refreshMinutes = next.refreshMinutes; changed.push('refreshMinutes'); }
          if ('randomEventsEnabled' in filtered) { st.randomEventsEnabled = next.randomEventsEnabled; changed.push('randomEventsEnabled'); }
          if ('randomEvents' in filtered) { st.randomEvents = next.randomEvents; changed.push('randomEvents'); }
          if ('emotions' in filtered) {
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
          const templateOnlyNote = 'initialSleepiness' in filtered ? 'initialSleepiness only applies to scope=template; ignored' : '';
          if ('voiceOutput' in filtered) { st.voiceOutput = next.voiceOutput; changed.push('voiceOutput'); }
          // Do NOT touch updatedAt: it is the emotion-decay clock (advanced only by advanceEmotions).
          // A config edit does not change the current emotion values, so resetting it here would swallow
          // the decay accumulated since the last advance. Next advance settles from the real last instant.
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
    description: "View a summary of your current psychological-state settings: emotion/sleepiness rates, sleepiness drain, random-events switch and count, recent self-reported changes, whitelist status, etc.",
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_toolCallId, _params) {
      try {
        const cfg = getConfig();
        const agent = await agentFor();
        if (!agent) return fail('Cannot determine the current agent, please retry');
        const st = resolveAgentState(agent.state, cfg);
        const lines = [
          `Timezone: ${st.timezone}; injection budget ${st.budgetChars} chars; time-label rounding ${st.refreshMinutes} min`,
          `Emotion state: growth rates and sleepiness rate are reported by you via psyche_feel and persist until you report again`,
          `Sleepiness: +${st.sleepinessCfg.drainPerReplyChar} per reply character; reported rate ${agent.state.sleepinessRate}/h (negative = recover)`,
          `Random events: ${st.randomEventsEnabled ? 'on' : 'off'}, ${st.randomEvents.length} total`,
          `Voice output: ${st.voiceOutput ? 'on' : 'off'}`,
        ];
        // Surface the recent emotion-change history (otherwise moodHistory is written but never read).
        const moodRecent = agent.state.moodHistory.slice(0, 3);
        const moodText = moodRecent.length > 0
          ? moodRecent.map((m) => {
              const when = Number.isFinite(m.at) && m.at > 0
                ? new Date(m.at).toLocaleString('en-US', { timeZone: st.timezone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
                : '';
              return when ? `${when} ${m.reason}` : m.reason;
            }).join('; ')
          : '(no records)';
        lines.push(`Recent emotion changes: ${moodText}`);
        const wl = cfg.allSessions ? 'all agents' : `${cfg.whitelist.length} agents`;
        lines.push(`Whitelist: ${wl} (the whitelist can only be edited in openclaw.json)`);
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
      "Reset the current agent's psychological state to template initial values. scope=all (default) resets everything; or reset one category alone: emotions=emotion distribution, growth rates and history, sleepiness=sleepiness value and reported rate, schedule=this agent's own schedule, events=random-event runtime state (active effects/cooldown/dice records), config=config parameters (timezone/injection budget/time granularity/emotion categories/sleepiness drain/random-event list and switch).",
    parameters: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['all', 'emotions', 'sleepiness', 'schedule', 'events', 'config'],
          description: 'Reset scope, default all',
        },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      try {
        const cfg = getConfig();
        const agentId = authorizedAgentId();
        if (!agentId) return fail('Cannot determine the current agent, please retry');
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
            st.emotionGrowth = fresh.emotionGrowth;
            st.moodHistory = fresh.moodHistory;
            // Emotions were reset to a brand-new distribution, so the decay clock starts fresh here.
            st.updatedAt = now;
          } else if (scope === 'sleepiness') {
            st.sleepiness = fresh.sleepiness;
            st.sleepinessAt = fresh.sleepinessAt;
            st.sleepinessRate = fresh.sleepinessRate;
          } else if (scope === 'schedule') {
            st.scheduleItems = fresh.scheduleItems;
          } else if (scope === 'events') {
            st.activeEffects = [];
            st.eventLastHit = {};
            st.eventLastMinute = {};
          } else if (scope === 'config') {
            // Deleting config override fields reverts them to unset (reads fall back to the global config).
            delete st.timezone;
            delete st.budgetChars;
            delete st.refreshMinutes;
            delete st.emotionCategories;
            delete st.sleepinessCfg;
            delete st.randomEvents;
            delete st.randomEventsEnabled;
            delete st.voiceOutput;
          }
          // Do NOT touch updatedAt for sleepiness/schedule/events/config: it is the emotion-decay clock,
          // and those scopes leave emotions untouched. Resetting it here would swallow accumulated decay.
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
      "Report how you feel right now. Call this tool in the same turn as your reply, in parallel with other tools, whenever the conversation has changed your mood or energy. growth = per-hour activation rate for each emotion you feel activated (keys joy/sadness/anger/fear/disgust/surprise/contempt, each 0..1; higher grows that emotion faster; omit or 0 the ones not activated; calm has no rate). sleepinessRate = per-hour sleepiness change (-20..20, negative = becoming more awake/rested, positive = getting sleepier, e.g. from demanding mental work; use 0 when your energy is steady). You may set either or both. Values persist until you report again — nothing overwrites them. Between reports the last rate keeps applying and emotions keep decaying by their half-lives.",
    parameters: {
      type: 'object',
      properties: {
        growth: {
          type: 'object',
          additionalProperties: false,
          description: 'Per-hour activation rate 0..1 for each emotion you feel activated; omitted keys default to 0. calm has no rate.',
          properties: {
            joy: { type: 'number', minimum: 0, maximum: 1 },
            sadness: { type: 'number', minimum: 0, maximum: 1 },
            anger: { type: 'number', minimum: 0, maximum: 1 },
            fear: { type: 'number', minimum: 0, maximum: 1 },
            disgust: { type: 'number', minimum: 0, maximum: 1 },
            surprise: { type: 'number', minimum: 0, maximum: 1 },
            contempt: { type: 'number', minimum: 0, maximum: 1 },
          },
        },
        sleepinessRate: { type: 'number', minimum: -20, maximum: 20, description: 'Per-hour sleepiness change -20..20 (negative = recover); 0 = steady.' },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      try {
        const agentId = authorizedAgentId();
        if (!agentId) return fail('Cannot determine the current agent, please retry');
        const hasGrowth = params.growth !== undefined && params.growth !== null;
        const hasRate = params.sleepinessRate !== undefined && params.sleepinessRate !== null;
        if (!hasGrowth && !hasRate) return fail('Provide growth and/or sleepinessRate');

        const newGrowth = hasGrowth ? sanitizeGrowth(params.growth) : null;
        const newRate = hasRate ? sanitizeSleepinessRate(params.sleepinessRate) : null;

        return store.withAgentLock(agentId, async () => {
          const st = await store.get(agentId);
          const now = Date.now();
          const cfg = getConfig();
          const categories = resolveAgentState(st, cfg).emotionCategories;
          // Settle emotions and sleepiness to now under the OLD rates before installing new ones, so every
          // elapsed minute is integrated once at the rate that actually held during it (no retroactive change).
          const adv = advanceEmotions(categories, st.emotions, st.updatedAt, now);
          st.emotions = adv.values;
          st.updatedAt = adv.updatedAt;
          const advE = advanceSleepiness(st, now);
          st.sleepiness = advE.sleepiness;
          st.sleepinessAt = advE.sleepinessAt;
          if (newGrowth !== null) st.emotionGrowth = newGrowth;
          if (newRate !== null) st.sleepinessRate = newRate;
          const parts: string[] = [];
          if (newGrowth !== null) parts.push(`growth for ${Object.keys(newGrowth).length} emotion(s)`);
          if (newRate !== null) parts.push(`sleepiness rate ${newRate}/h`);
          st.moodHistory.unshift({ at: now, reason: `Self-reported: ${parts.join(', ')}` });
          if (st.moodHistory.length > 10) st.moodHistory = st.moodHistory.slice(0, 10);
          await store.set(agentId, st);
          return ok(`Recorded your inner state: ${parts.join(', ') || '(no change)'}.`);
        });
      } catch (error) {
        return fail(`Could not record inner state: ${(error as Error)?.message ?? String(error)}`);
      }
    },
  };

  return [scheduleSet, scheduleQuery, eventSet, eventQuery, configSet, configQuery, stateReset, feel];
}
