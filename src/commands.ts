/**
 * openclaw-psyche-flow — user-facing slash command.
 *
 * A single /psyche command dispatches on its argument:
 *   /psyche                 → concise status + hint
 *   /psyche verbose         → detailed inner state (read-only, no event roll, no state write)
 *   /psyche mood            → emotion shares + sleepiness
 *   /psyche mood reset      → reset this agent's state to template defaults
 *   /psyche schedule        → today's schedule
 *   /psyche help            → command list
 *
 * Commands are gated by the same whitelist as tools (fail-closed on a real agent id).
 * State views settle time-driven decay to `now` but never persist or roll random events.
 */
import { authorizeTool, type AgentContextLike } from './whitelist.js';
import { INJECTION_LIMITS, type ResolvedConfig } from './config.js';
import { resolveAgentState, defaultAgentState, type ResolvedAgentState } from './state.js';
import type { AgentState } from './types.js';
import { advanceEmotionState } from './advance.js';
import { advanceSleepiness } from './energy.js';
import {
  currentActivity, formatItem, formatScheduleText, upcoming,
  type CurrentActivity, type ScheduleItem,
} from './schedule.js';
import { displayShares } from './mood-math.js';
import { EMOTION_IDS, rankEmotions } from './emotions.js';

/** Minimal store surface the command handler needs. */
export interface CommandStore {
  get(agentId: string): Promise<AgentState>;
  set(agentId: string, state: AgentState): Promise<void>;
  withAgentLock<T>(agentId: string, fn: () => Promise<T>): Promise<T>;
}

export interface CommandDeps {
  store: CommandStore;
  getConfig: () => ResolvedConfig;
}

/** Context fields the handler reads from the host command context. */
export interface CommandContextLike extends AgentContextLike {
  args?: string;
}

export interface CommandResult {
  text: string;
}

const NOT_WHITELISTED =
  'You are not on the psyche-flow whitelist. Ask the admin to add you to the whitelist in openclaw.json, or remove the psyche-flow commands from your command allowlist.';

const HELP = [
  '/psyche — inspect your inner state',
  '  /psyche             concise status',
  '  /psyche verbose     detailed state (read-only)',
  '  /psyche mood        emotion shares + sleepiness',
  '  /psyche mood reset  reset state to template defaults',
  '  /psyche schedule    today’s schedule',
].join('\n');

/** Settled state snapshot shared by every state view: pure, never writes or rolls events. */
interface Snapshot {
  resolved: ResolvedAgentState;
  act: CurrentActivity;
  slot: ScheduleItem | null;
  emotions: Record<string, number>;
  sleepiness: number;
  sleepinessDtHours: number;
}

function settleSnapshot(state: AgentState, config: ResolvedConfig, now: number): Snapshot {
  const resolved = resolveAgentState(state, config);
  const items = [...config.scheduleItems, ...state.scheduleItems];
  const act = currentActivity(items, now, resolved.timezone);
  const slot = act.kind === 'item' ? act.item : null;
  const emotions = advanceEmotionState(
    resolved.emotionCategories, state.emotions, state.updatedAt, now,
  );
  let sleepiness = state.sleepiness;
  let sleepinessDtHours = 0;
  if (slot) {
    sleepinessDtHours = now > state.sleepinessAt ? (now - state.sleepinessAt) / 3600e3 : 0;
    sleepiness = advanceSleepiness(state.sleepiness, slot.sleepinessRate ?? 0, sleepinessDtHours);
  }
  return { resolved, act, slot, emotions, sleepiness, sleepinessDtHours };
}

/** Top non-calm emotions for a one-line summary; falls back to calm when none are active. */
function moodSummary(shown: Record<string, number>): string {
  const top = rankEmotions(shown, 2, ['calm'])
    .filter((e) => e.share > 0)
    .map((e) => `${e.id} ${Math.round(e.share * 100)}%`);
  return top.length > 0 ? top.join(' · ') : `calm ${Math.round((shown.calm ?? 0) * 100)}%`;
}

const whitelistLabel = (config: ResolvedConfig): string =>
  config.allSessions ? 'all sessions' : config.whitelist.length > 0 ? config.whitelist.join(', ') : 'none';

/** Concise status: a short snapshot, not a config dump. */
function renderStatus(state: AgentState, config: ResolvedConfig, now: number): string {
  const s = settleSnapshot(state, config, now);
  const items = [...config.scheduleItems, ...state.scheduleItems];
  // "Next" means the next occurrence after the current one; the current entry is already shown as
  // activity, so showing it again here would be the same duplicate as in the old verbose view.
  const next = upcoming(items, now, s.resolved.timezone, 5)
    .find((u) => !(u.label === 'Today' && s.act.kind === 'item' && u.item === s.act.item));
  const nextText = next
    ? ` · next: ${next.label === 'Today' ? '' : `${next.label} `}${formatItem(next.item)}`
    : '';
  return [
    'PsycheFlow status:',
    `  agent: ${state.agentId} · whitelist: ${whitelistLabel(config)} · timezone: ${s.resolved.timezone}`,
    `  mood: ${moodSummary(displayShares(s.emotions))}`,
    `  sleepiness: ${s.sleepiness.toFixed(2)}/100`,
    `  activity: ${s.act.kind === 'item' ? formatItem(s.act.item) : 'free time now'}`,
    `  schedule: ${config.scheduleItems.length} global + ${state.scheduleItems.length} agent · events: ${s.resolved.randomEventsEnabled ? 'on' : 'off'} (${s.resolved.randomEvents.length})${nextText}`,
    '  Details: /psyche verbose · /psyche help',
  ].join('\n');
}

/** Detailed state: full-precision emotions, sleepiness sources, activity/gains, effects, events, config. */
function renderVerbose(state: AgentState, config: ResolvedConfig, now: number): string {
  const s = settleSnapshot(state, config, now);
  const r = s.resolved;
  const shown = displayShares(s.emotions);
  const iso = (t: number) => (Number.isFinite(t) ? new Date(t).toISOString() : '—');

  const emotionLines = EMOTION_IDS.map((id) => {
    const internal = s.emotions[id] ?? 0;
    return `  ${id.padEnd(10)} internal ${internal.toFixed(6)}   display ${String(Math.round((shown[id] ?? 0) * 100)).padStart(3)}%`;
  });
  const internalSum = EMOTION_IDS.reduce((sum, id) => sum + (s.emotions[id] ?? 0), 0);

  const rate = s.slot
    ? `${(s.slot.sleepinessRate ?? 0).toFixed(3)}/h → limit ${(s.slot.sleepinessRate ?? 0) >= 0 ? 100 : 0} (dt=${s.sleepinessDtHours.toFixed(2)}h)`
    : 'none (holds)';
  const slotGains = s.slot
    ? `voice=${s.slot.voiceGain ?? 1} · sticker=${s.slot.stickerGain ?? 1}`
    : 'none';

  const effects = state.activeEffects.filter((e) => Number.isFinite(e.endsAt) && e.endsAt > now);
  const effectLines = effects.length > 0
    ? effects.map((e) => `  - ${e.name}: ${e.text} (until ${iso(e.endsAt)})`)
    : ['  none'];
  const eventLines = r.randomEvents.length > 0
    ? r.randomEvents.map((e) => `  - ${e.id}: last hit ${iso(state.eventLastHit[e.id] ?? NaN)}, minute gate ${state.eventLastMinute[e.id] ?? '—'}`)
    : ['  none'];
  const halfLives = r.emotionCategories
    .map((c) => `${c.id} ${c.halfLifeHours === null ? '—' : `${c.halfLifeHours}h`}`)
    .join(' · ');
  const overrideKeys = [
    'sleepinessCfg', 'timezone', 'refreshMinutes', 'emotionCategories',
    'randomEvents', 'randomEventsEnabled', 'voiceOutput', 'stickersOutput',
  ].filter((k) => (state as unknown as Record<string, unknown>)[k] !== undefined);
  // Reuse the shared day renderer, but drop its "In progress" marker (Activity already shows the
  // current entry) and indent the whole block so it sits under the Schedule heading like other fields.
  const scheduleText = formatScheduleText([...config.scheduleItems, ...state.scheduleItems], 'today', now, r.timezone)
    .replace(/^- In progress: /gm, '- ')
    .split('\n')
    .map((line) => (line === '' ? '' : `  ${line}`))
    .join('\n');

  return [
    `PsycheFlow — detailed state (${iso(now)})`,
    `  agent: ${state.agentId} · whitelist: ${whitelistLabel(config)} · allSessions: ${config.allSessions}`,
    '',
    'Emotions (internal double → display):',
    ...emotionLines,
    `  internal sum: ${internalSum.toFixed(6)}`,
    '',
    'Sleepiness:',
    `  value: ${s.sleepiness.toFixed(2)} / 100 · updated: ${iso(state.sleepinessAt)}`,
    `  reply drain: ${r.sleepinessCfg.drainPerReplyChar} / reply char · rate: ${rate}`,
    '',
    'Activity:',
    `  now: ${s.act.kind === 'item' ? formatItem(s.act.item) : 'free time now'}`,
    `  slot output gains: ${slotGains}`,
    '',
    `Active effects (${effects.length}):`,
    ...effectLines,
    '',
    `Events: ${r.randomEventsEnabled ? 'on' : 'off'} (${r.randomEvents.length}):`,
    ...eventLines,
    '',
    'Config (resolved):',
    `  timezone: ${r.timezone} · injection: ${config.injectionMode} (${INJECTION_LIMITS[config.injectionMode]} chars) · refreshMinutes: ${r.refreshMinutes} · voice: ${r.voiceOutput ? 'on' : 'off'} · stickers: ${r.stickersOutput ? 'on' : 'off'}`,
    `  half-lives: ${halfLives}`,
    `  agent overrides: ${overrideKeys.length > 0 ? overrideKeys.join(', ') : 'none'}`,
    '',
    `Schedule: ${config.scheduleItems.length} global + ${state.scheduleItems.length} agent`,
    scheduleText,
  ].join('\n');
}

/** Current emotion shares + sleepiness; same settled snapshot, no side effects. */
function renderMood(state: AgentState, config: ResolvedConfig, now: number): string {
  const s = settleSnapshot(state, config, now);
  const shown = displayShares(s.emotions);
  const lines = Object.entries(shown)
    .sort((a, b) => b[1] - a[1])
    .map(([id, share]) => `  ${id.padEnd(10)} ${String(Math.round(share * 100)).padStart(3)}%`);
  return [
    'Mood (current):',
    ...lines,
    '',
    `Sleepiness: ${s.sleepiness.toFixed(2)} / 100`,
  ].join('\n');
}

/**
 * Build the /psyche command definition. The handler is fail-closed: no agent id or an agent outside
 * the whitelist gets a clear rejection and nothing is read or written.
 */
export function createPsycheCommand(deps: CommandDeps) {
  return {
    name: 'psyche',
    description: 'Inspect your inner state: status, verbose, mood, schedule. Use /psyche for help.',
    acceptsArgs: true,
    requireAuth: true,
    async handler(ctx: CommandContextLike): Promise<CommandResult> {
      const decision = authorizeTool(
        { agentId: ctx.agentId, sessionKey: ctx.sessionKey },
        deps.getConfig(),
      );
      if (!decision.allowed || !decision.agentId) return { text: NOT_WHITELISTED };

      const agentId = decision.agentId;
      const cfg = deps.getConfig();
      const args = (ctx.args ?? '').trim().toLowerCase();
      const parts = args.split(/\s+/).filter(Boolean);
      const sub = parts[0] ?? '';
      const now = Date.now();

      if (sub === 'mood') {
        if (parts[1] === 'reset') {
          await deps.store.withAgentLock(agentId, async () => {
            await deps.store.set(agentId, defaultAgentState(agentId, cfg));
          });
          return { text: 'State reset to template defaults.' };
        }
        const state = await deps.store.get(agentId);
        return { text: renderMood(state, cfg, now) };
      }

      if (sub === 'schedule') {
        const state = await deps.store.get(agentId);
        const resolved = resolveAgentState(state, cfg);
        return { text: formatScheduleText([...cfg.scheduleItems, ...state.scheduleItems], 'today', now, resolved.timezone) };
      }

      if (sub === 'verbose') {
        const state = await deps.store.get(agentId);
        return { text: renderVerbose(state, cfg, now) };
      }

      if (sub === 'help') return { text: HELP };

      if (sub !== '' && sub !== 'status') {
        return { text: `Unknown argument: ${sub}\n\n${HELP}` };
      }

      const state = await deps.store.get(agentId);
      return { text: renderStatus(state, cfg, now) };
    },
  };
}
