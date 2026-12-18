/**
 * PsycheFlow 1.0 — user-facing /psyche command.
 *
 *   /psyche                 → concise status
 *   /psyche verbose         → detailed state (read-only; no event roll, no state write)
 *   /psyche mood            → emotion shares + sleepiness + friction
 *   /psyche mood reset      → reset this agent's state to template defaults
 *   /psyche schedule        → today's schedule
 *   /psyche help            → command list
 *
 * Views settle time through the same step() operator used by the hooks (pure snapshot, never persisted).
 * Gated by the same whitelist as tools.
 */
import { authorizeTool, type AgentContextLike } from './whitelist.js';
import { INJECTION_LIMITS, resolveForAgent, type ResolvedConfig } from './config.js';
import { resetCore } from './state.js';
import { step } from './model/step.js';
import { stepContext } from './step-context.js';
import { EMOTION_IDS, sharesOf } from './model/emotions.js';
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
  '  /psyche mood        emotion shares + sleepiness + friction',
  '  /psyche mood reset  reset state to template defaults',
  '  /psyche schedule    today’s schedule',
].join('\n');

interface Snapshot {
  cfg: ResolvedConfig;
  logits: Record<string, number>;
  shares: Record<string, number>;
  sleepiness: number;
  S: number;
  irritation: number;
  act: CurrentActivity;
}

/** Pure read snapshot: step() advances time for the view only; nothing is persisted or rolled. */
function snapshot(state: AgentState, config: ResolvedConfig, now: number): Snapshot {
  const cfg = resolveForAgent(config, state.overrides);
  const { env, activity: act } = stepContext(cfg, now, state.scheduleItems);
  const result = step(state.core, now, env);
  return {
    cfg, logits: result.state.logits, shares: sharesOf(result.state.logits), sleepiness: result.sleepiness,
    S: result.state.S, irritation: result.state.irritation, act,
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
    `  mood: ${moodPhrase(s.logits)}`,
    `  sleepiness: ${s.sleepiness.toFixed(2)}/100 (S ${s.S.toFixed(1)} + circadian) · ${energyLine(s.sleepiness)}`,
    `  friction: ${s.irritation.toFixed(1)}/100`,
    `  activity: ${s.act.kind === 'item' ? formatItem(s.act.item) : 'free time now'}`,
    `  schedule: ${config.scheduleItems.length} global + ${state.scheduleItems.length} agent · events: ${s.cfg.randomEventsEnabled ? 'on' : 'off'} (${s.cfg.randomEvents.length})${nextText}`,
    '  Details: /psyche verbose · /psyche help',
  ].join('\n');
}

function renderVerbose(state: AgentState, config: ResolvedConfig, now: number): string {
  const s = snapshot(state, config, now);
  const iso = (t: number) => (Number.isFinite(t) ? new Date(t).toISOString() : '—');
  const emotionLines = EMOTION_IDS.map((id) =>
    `  ${id.padEnd(12)} logit ${state.core.logits[id].toFixed(4)}   display ${String(Math.round((s.shares[id] ?? 0) * 100)).padStart(3)}%`);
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
    'Emotions (Plutchik logits → display):',
    ...emotionLines,
    '',
    'Sleepiness (two-process):',
    `  displayed: ${s.sleepiness.toFixed(2)}/100 · homeostatic S: ${s.S.toFixed(2)} · circadian included`,
    '',
    `Friction: ${s.irritation.toFixed(2)}/100`,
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
    'Config (resolved):',
    `  timezone: ${s.cfg.timezone} · injection: ${config.injectionMode} (${INJECTION_LIMITS[config.injectionMode]} chars) · refreshMinutes: ${s.cfg.refreshMinutes} · voice: ${s.cfg.voiceOutput ? 'on' : 'off'} · stickers: ${s.cfg.stickersOutput ? 'on' : 'off'}`,
    `  agent overrides: ${overrideKeys.length > 0 ? overrideKeys.join(', ') : 'none'}`,
    '',
    `Schedule: ${config.scheduleItems.length} global + ${state.scheduleItems.length} agent`,
    scheduleText,
  ].join('\n');
}

function renderMood(state: AgentState, config: ResolvedConfig, now: number): string {
  const s = snapshot(state, config, now);
  const lines = EMOTION_IDS
    .map((id) => ({ id, share: s.shares[id] ?? 0 }))
    .sort((a, b) => b.share - a.share)
    .map((e) => `  ${e.id.padEnd(12)} ${String(Math.round(e.share * 100)).padStart(3)}%`);
  return [
    'Mood (current):',
    ...lines,
    '',
    `Sleepiness: ${s.sleepiness.toFixed(2)} / 100`,
    `Friction: ${s.irritation.toFixed(2)} / 100`,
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
