/**
 * User-facing /psyche command (read-only views).
 *
 *   /psyche                 → concise status
 *   /psyche verbose         → detailed state (read-only; no event roll, no state write)
 *   /psyche mood            → emotion intensities + sleepiness + friction
 *   /psyche mood reset      → reset this agent's state to template defaults
 *   /psyche schedule        → today's schedule
 *   /psyche help            → command list
 *
 * Views settle time through the SAME facade the hooks use (pure snapshot, never
 * persisted). Intensities come from CoreOutput — never re-derived from logits.
 */
import { authorizeTool, type AgentContextLike } from './whitelist.js';
import { INJECTION_LIMITS, resolveForAgent, type ResolvedConfig } from './config.js';
import { resetCore } from './state.js';
import { advance, emptyBridgeRuntime } from './bridge/index.js';
import { stepContext } from './step-context.js';
import { EMOTION_IDS as EMOTION_ID_ARRAY } from './core/index.js';
import { formatItem, formatScheduleText, upcoming, type CurrentActivity } from './schedule.js';
import { energyLine, moodPhrase } from './injection.js';
import type { AgentState } from './types.js';

export interface CommandStore {
  get(agentId: string): Promise<AgentState>;
  set(agentId: string, state: AgentState): Promise<void>;
  withAgentLock<T>(agentId: string, fn: () => Promise<T>): Promise<T>;
}
export interface CommandDeps { store: CommandStore; getConfig: () => ResolvedConfig; }
export interface CommandContextLike extends AgentContextLike { args?: string; }
export interface CommandResult { text: string; }

const NOT_WHITELISTED =
  'You are not on the psyche-flow whitelist. Ask the admin to add you to the whitelist in openclaw.json, or remove the psyche-flow commands from your command allowlist.';

const HELP = [
  '/psyche — inspect your inner state',
  '  /psyche             concise status',
  '  /psyche verbose     detailed state (read-only)',
  '  /psyche mood        emotion intensities + sleepiness + friction',
  '  /psyche mood reset  reset state to template defaults',
  '  /psyche schedule    today’s schedule',
].join('\n');

interface Snapshot {
  cfg: ResolvedConfig;
  intensities: Record<string, number>;
  logits: Record<string, number>;
  slow: Record<string, number>;
  sleepiness: number;
  S: number;
  friction: number;
  act: CurrentActivity;
}

/** Pure read snapshot: facade advances time for the view only; nothing persisted. */
function snapshot(state: AgentState, config: ResolvedConfig, now: number): Snapshot {
  const cfg = resolveForAgent(config, state.overrides);
  const { localHour, activity: act, plan, cueOnset, cueKey } = stepContext(cfg, now, state.scheduleItems);
  const r = advance({
    core: state.core, runtime: state.bridge ?? emptyBridgeRuntime(),
    config: cfg.core, inputs: [], now, localHour, plan, cueOnset, cueKey,
  });
  const out = r.output.core;
  return {
    cfg, intensities: out.intensities, logits: out.state.logits, slow: out.state.slow,
    sleepiness: r.output.displaySleepiness, S: out.state.S, friction: out.state.friction, act,
  };
}
const whitelistLabel = (c: ResolvedConfig): string =>
  c.allSessions ? 'all sessions' : c.whitelist.length > 0 ? c.whitelist.join(', ') : 'none';

function renderStatus(state: AgentState, config: ResolvedConfig, now: number): string {
  const s = snapshot(state, config, now);
  const items = [...s.cfg.scheduleItems, ...state.scheduleItems];
  const next = upcoming(items, now, s.cfg.timezone, 5)
    .find((u) => !(u.label === 'Today' && s.act.kind === 'item' && u.item === s.act.item));
  const nextText = next
    ? ` · next: ${next.label === 'Today' ? '' : `${next.label} `}${formatItem(next.item)}`
    : '';
  return [
    'PsycheFlow status:',
    `  agent: ${state.agentId} · whitelist: ${whitelistLabel(config)} · timezone: ${s.cfg.timezone}`,
    `  mood: ${moodPhrase(s.intensities)}`,
    `  sleepiness: ${s.sleepiness.toFixed(2)}/100 (S ${s.S.toFixed(1)} + circadian) · ${energyLine(s.sleepiness)}`,
    `  friction: ${s.friction.toFixed(1)}/100`,
    `  activity: ${s.act.kind === 'item' ? formatItem(s.act.item) : 'free time now'}`,
    `  schedule: ${config.scheduleItems.length} global + ${state.scheduleItems.length} agent · events: ${s.cfg.randomEventsEnabled ? 'on' : 'off'} (${s.cfg.randomEvents.length})${nextText}`,
    '  Details: /psyche verbose · /psyche help',
  ].join('\n');
}

function renderVerbose(state: AgentState, config: ResolvedConfig, now: number): string {
  const s = snapshot(state, config, now);
  const iso = (t: number) => (Number.isFinite(t) ? new Date(t).toISOString() : '—');
  const emotionLines = EMOTION_ID_ARRAY.map((id) =>
    `  ${id.padEnd(12)} intensity ${String(Math.round((s.intensities[id] ?? 0) * 100)).padStart(3)}%   logit ${s.logits[id].toFixed(4)}   slow ${s.slow[id].toFixed(4)}`);
  const effects = state.activeEffects.filter((e) => Number.isFinite(e.endsAt) && e.endsAt > now);
  const effectLines = effects.length > 0
    ? effects.map((e) => `  - ${e.name}: ${e.text} (until ${iso(e.endsAt)})`) : ['  none'];
  const eventLines = s.cfg.randomEvents.length > 0
    ? s.cfg.randomEvents.map((e) => `  - ${e.id}: last hit ${iso(state.eventLastHit[e.id] ?? NaN)}`) : ['  none'];
  const overrideKeys = Object.keys(state.overrides).filter((k) => (state.overrides as Record<string, unknown>)[k] !== undefined);
  const scheduleText = formatScheduleText([...config.scheduleItems, ...state.scheduleItems], 'today', now, s.cfg.timezone)
    .replace(/^- In progress: /gm, '- ')
    .split('\n').map((line) => (line === '' ? '' : `  ${line}`)).join('\n');
  return [
    `PsycheFlow — detailed state (${iso(now)})`,
    `  agent: ${state.agentId} · whitelist: ${whitelistLabel(config)} · allSessions: ${config.allSessions}`,
    '',
    'Emotions (independent intensity · logit · slow phase):',
    ...emotionLines,
    '',
    'Sleepiness (two-process):',
    `  displayed: ${s.sleepiness.toFixed(2)}/100 · homeostatic S: ${s.S.toFixed(2)} · circadian included`,
    '',
    `Friction: ${s.friction.toFixed(2)}/100`,
    '',
    'Activity:',
    `  now: ${s.act.kind === 'item' ? formatItem(s.act.item) : 'free time now'}`,
    `  slot gains: ${s.act.kind === 'item' ? `voice=${s.act.item.voiceGain ?? 1} · sticker=${s.act.item.stickerGain ?? 1}` : 'none'}`,
    '',
    `Active effects (${effects.length}):`,
    ...effectLines,
    '',
    `Events: ${s.cfg.randomEventsEnabled ? 'on' : 'off'} (${s.cfg.randomEvents.length}):`,
    ...eventLines,
    '',
    `Config (resolved):`,
    `  timezone: ${s.cfg.timezone} · injection: ${config.injectionMode} (${INJECTION_LIMITS[config.injectionMode]} chars) · refreshMinutes: ${s.cfg.refreshMinutes} · voice: ${s.cfg.voiceOutput ? 'on' : 'off'} · stickers: ${s.cfg.stickersOutput ? 'on' : 'off'}`,
    `  agent overrides: ${overrideKeys.length > 0 ? overrideKeys.join(', ') : 'none'}`,
    '',
    `Schedule: ${config.scheduleItems.length} global + ${state.scheduleItems.length} agent`,
    scheduleText,
  ].join('\n');
}

function renderMood(state: AgentState, config: ResolvedConfig, now: number): string {
  const s = snapshot(state, config, now);
  const lines = EMOTION_ID_ARRAY
    .map((id) => ({ id, intensity: s.intensities[id] ?? 0 }))
    .sort((a, b) => b.intensity - a.intensity)
    .map((e) => `  ${e.id.padEnd(12)} ${String(Math.round(e.intensity * 100)).padStart(3)}%`);
  return [
    'Mood (current):',
    ...lines,
    '',
    `Sleepiness: ${s.sleepiness.toFixed(2)} / 100`,
    `Friction: ${s.friction.toFixed(2)} / 100`,
  ].join('\n');
}

export function createPsycheCommand(deps: CommandDeps) {
  return {
    name: 'psyche',
    description: 'Inspect your inner state: status, verbose, mood, schedule. Use /psyche for help.',
    acceptsArgs: true,
    requireAuth: true,
    async handler(ctx: CommandContextLike): Promise<CommandResult> {
      const decision = authorizeTool({ agentId: ctx.agentId, sessionKey: ctx.sessionKey }, deps.getConfig());
      if (!decision.allowed || !decision.agentId) return { text: NOT_WHITELISTED };
      const agentId = decision.agentId;
      const cfg = deps.getConfig();
      const parts = (ctx.args ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
      const sub = parts[0] ?? '';
      const now = Date.now();

      if (sub === 'mood') {
        if (parts[1] === 'reset') {
          await deps.store.withAgentLock(agentId, async () => {
            const st = await deps.store.get(agentId);
            await deps.store.set(agentId, resetCore(st, cfg, false));
          });
          return { text: 'Inner state reset to template defaults.' };
        }
        return { text: renderMood(await deps.store.get(agentId), cfg, now) };
      }
      if (sub === 'schedule') {
        const state = await deps.store.get(agentId);
        const resolved = resolveForAgent(cfg, state.overrides);
        return { text: formatScheduleText([...cfg.scheduleItems, ...state.scheduleItems], 'today', now, resolved.timezone) };
      }
      if (sub === 'verbose') return { text: renderVerbose(await deps.store.get(agentId), cfg, now) };
      if (sub === 'help') return { text: HELP };
      if (sub !== '' && sub !== 'status') return { text: `Unknown argument: ${sub}\n\n${HELP}` };
      return { text: renderStatus(await deps.store.get(agentId), cfg, now) };
    },
  };
}
