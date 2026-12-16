/**
 * openclaw-psyche-flow — injection block assembly.
 *
 * Assembly order (matches the order diagram at the top of src/prompts.ts; top-to-bottom = final output):
 *   guardText → time/activity + mood (core group, shared 60% budget) → today's state → upcoming schedule → instruction.
 * The guard is always first and kept whole; the core group truncates from the tail (mood yields first); data
 * sections truncate from the tail when out of space; the instruction is always last and dropped whole when out of space.
 * Activity/mood/schedule/event lines are labeled as data; the final line is the only behavior guidance.
 * Output is always ≤ maxChars; length measured by [...str].length. Pure function, does not mutate input.
 */
import { clamp } from './utils.js';
import {
  sanitizeScheduleItems, timeInZone, currentActivity, upcoming, formatItem,
} from './schedule.js';
import { topEmotions } from './emotions.js';
import { advanceEmotionState } from './advance.js';
import { approachSleepiness } from './energy.js';
import { activeEvents } from './events.js';
import { resolveAgentState } from './state.js';
import { voiceProbability } from './voice.js';
import { SLEEPINESS_INSTRUCTIONS, BEHAVIOR_INSTRUCTION, DATA_GUARD, voiceHint } from './prompts.js';
import type { AgentState } from './types.js';
import type { ResolvedConfig } from './config.js';

const clen = (s: string): number => [...s].length;

/** Round down to a minutes bucket (invalid minutes → 5). */
export function roundTime(now: unknown, minutes: unknown): number {
  const to = Number.isFinite(now as number) ? Number(now) : 0;
  const m = Number.isFinite(minutes as number) && Number(minutes) >= 1 ? Math.floor(Number(minutes)) : 5;
  return Math.floor(to / (m * 60e3)) * (m * 60e3);
}

/** Truncate from the tail by codepoint and append '…'; returns null (drop the whole block) when space < 2 chars. */
function truncateTo(text: string, space: number): string | null {
  if (space <= 1) return null;
  if (clen(text) <= space) return text;
  return [...text].slice(0, space - 1).join('') + '…';
}

/** Sleepiness 10-level soft guidance, one level per 10 points. */
export function sleepinessInstruction(s: unknown): string {
  const v = Number.isFinite(s as number) ? clamp(Number(s), 0, 100) : 25;
  const idx = v >= 90 ? 0 : v >= 80 ? 1 : v >= 70 ? 2 : v >= 60 ? 3 : v >= 50 ? 4
    : v >= 40 ? 5 : v >= 30 ? 6 : v >= 20 ? 7 : v >= 10 ? 8 : 9;
  return SLEEPINESS_INSTRUCTIONS[idx];
}

interface InjectionParts {
  timeLabel?: string;
  activityText?: string;
  stateText?: string;
  effectsText?: string;
  scheduleText?: string;
  instructionText?: string;
  guardText?: string;
  maxChars?: number;
}

/** Role of a section in the final output, deciding its budget-allocation strategy. */
type SectionRole = 'guard' | 'core' | 'data' | 'instruction';

interface SectionSpec {
  key: keyof InjectionParts;
  role: SectionRole;
  /** When out of space: true=truncate from the tail; false=drop the whole block. */
  truncate: boolean;
}

/**
 * Order and budget strategy of the injection block (array order = final output order). The guard is always
 * first and kept whole; the core group (time/activity/mood) shares 60% of the content budget and truncates
 * from the tail; data sections truncate from the tail when out of space; the instruction is always last and
 * dropped whole when out of space. To add a data block, append one row here — buildInjection assembles in order.
 */
const SECTION_ORDER: readonly SectionSpec[] = [
  { key: 'guardText',       role: 'guard',       truncate: false },
  { key: 'timeLabel',       role: 'core',        truncate: true  },
  { key: 'activityText',    role: 'core',        truncate: true  },
  { key: 'stateText',       role: 'core',        truncate: true  },
  { key: 'effectsText',     role: 'data',        truncate: true  },
  { key: 'scheduleText',    role: 'data',        truncate: true  },
  { key: 'instructionText', role: 'instruction', truncate: false },
] as const;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * Assemble the injection block. The optional data-boundary guard (guardText) is emitted FIRST and in
 * full — its length is reserved out of the budget before anything else, so it can never be pushed out
 * or truncated by schedule/event data. Remaining budget (≤ maxChars − guard) is then allocated by
 * SECTION_ORDER: core (time+activity+mood) ≤ 60% of the content budget; data sections truncated from
 * the tail; instruction always last and dropped entirely if space is insufficient.
 */
export function buildInjection(parts: InjectionParts): string {
  const p = parts ?? {};
  const maxChars = Number.isFinite(Number(p.maxChars))
    ? clamp(Math.floor(Number(p.maxChars)), 1, 4000)
    : 1200;

  // 1) Guard is always first and kept whole (budget priority); only truncated if the total budget is smaller
  //    than the guard (unreachable with the 200-char config lower bound).
  const guard = str(p.guardText);
  const guardOut = clen(guard) > maxChars ? [...guard].slice(0, maxChars).join('') : guard;
  const reserved = guardOut !== '' ? clen(guardOut) + 2 : 0; // +2 for the blank-line separator
  const contentMax = Math.max(0, maxChars - reserved);

  // 2) Core group: time + activity (merged into a single prefix with one ellipsis) + mood (suffix). Shares 60%
  //    of the content budget, truncated from the tail.
  const timeLabel = str(p.timeLabel);
  const activityText = str(p.activityText);
  let prefix = timeLabel + (timeLabel !== '' && activityText !== '' ? ' ' : '') + activityText;
  let suffix = str(p.stateText);
  const coreBudget = Math.max(0, Math.floor(contentMax * 0.6) - 2);
  if (clen(prefix) + clen(suffix) > coreBudget) {
    const cutSuffix = truncateTo(suffix, Math.max(0, coreBudget - clen(prefix)));
    if (cutSuffix === null) {
      suffix = '';
      prefix = truncateTo(prefix, coreBudget) ?? '';
    } else {
      suffix = cutSuffix;
      if (clen(prefix) + clen(suffix) > coreBudget) prefix = truncateTo(prefix, coreBudget - clen(suffix)) ?? '';
    }
  }

  const blocks: string[] = [prefix, suffix].filter((s) => s !== '');
  const used = (): number => blocks.reduce((acc, s, i) => acc + clen(s) + (i > 0 ? 2 : 0), 0);
  const space = (): number => contentMax - used() - (blocks.length > 0 ? 2 : 0);

  // 3) data + instruction sections are assembled in SECTION_ORDER: data truncates from the tail when out of
  //    space, instruction is dropped whole when out of space.
  for (const spec of SECTION_ORDER) {
    if (spec.role !== 'data' && spec.role !== 'instruction') continue;
    const s = str(p[spec.key]);
    if (s === '') continue;
    const avail = space();
    if (avail >= clen(s)) {
      blocks.push(s);
    } else if (spec.truncate) {
      const cut = truncateTo(s, avail);
      if (cut !== null) blocks.push(cut);
    }
  }

  const content = blocks.join('\n\n');
  const contentOut = clen(content) <= contentMax ? content : [...content].slice(0, contentMax).join('');
  if (guardOut === '') return contentOut;
  return contentOut !== '' ? `${guardOut}\n\n${contentOut}` : guardOut;
}

/**
 * Assemble the full injection block (the single entry for before_prompt_build). Internally advances
 * the emotion distribution / sleepiness (snapshot, not persisted); output is always ≤ resolved
 * budgetChars; pure: does not mutate the passed state. Config-override fields fall back to global
 * config via resolveAgentState.
 */
export function renderInjection(
  state: AgentState,
  scheduleItems: unknown,
  now: unknown,
  config: ResolvedConfig,
): string {
  const items = sanitizeScheduleItems(scheduleItems);
  const to = Number.isFinite(now as number) ? Number(now) : Date.now();
  const resolved = resolveAgentState(state, config);
  const zone = resolved.timezone;

  const caNow = currentActivity(items, to, zone);
  const slot = caNow.kind === 'item' ? caNow.item : null;
  const grown = advanceEmotionState(
    resolved.emotionCategories, state.emotions, slot?.emotionTargets ?? null, slot?.tauHours ?? 2,
    state.updatedAt, to,
  );
  // Sleepiness is advanced by advanceAgentState before renderInjection in the live path; here it is
  // advanced to `to` only when a schedule target is active (mirroring advance.ts), else held.
  let sleepiness = state.sleepiness;
  if (slot && slot.sleepinessTarget !== undefined && slot.sleepinessTarget !== null) {
    const dtHours = to > state.sleepinessAt ? (to - state.sleepinessAt) / 3600e3 : 0;
    sleepiness = approachSleepiness(state.sleepiness, slot.sleepinessTarget, dtHours, slot.tauHours ?? 2);
  }
  const sleepinessRes = { sleepiness };

  const t = timeInZone(roundTime(to, resolved.refreshMinutes), zone);
  const timeLabel = `It is ${t.weekdayName} ${t.hhmm} (${zone}).`;

  const ca = currentActivity(items, to, zone);
  const activityText = ca.kind === 'item'
    ? `Activity (data): ${formatItem(ca.item)}`
    : 'Activity (data): free time now.';

  const catNames: Record<string, string> = Object.fromEntries(
    resolved.emotionCategories.map((c) => [c.id, c.name]),
  );
  // Show only the top 3 non-calm emotions — never a calm percentage. Zero-percent emotions are dropped.
  const top = topEmotions(grown, 3, catNames, ['calm']).filter((e) => e.percent > 0);
  const stateText = top.length > 0
    ? `Mood (state data): ${top.map((e) => `${e.name} ${e.percent}%`).join(' · ')}.`
    : 'Mood (state data): calm.';

  const effects = activeEvents(state, to);
  const effectsText = effects.length > 0 ? `Today's state (data): ${effects.map((e) => e.text).join('; ')}` : '';

  const upToday = upcoming(items, to, zone, 5).filter((u) => u.label === 'Today');
  const scheduleText = upToday.length > 0
    ? `Up next (data): ${upToday.map((u) => formatItem(u.item)).join('; ')}`
    : 'Up next (data): nothing scheduled for the rest of today.';

  // When voiceOutput is on, append the voice tendency score as a hint (a deterministic score, not a sampled probability or command),
  // including a length expectation that scales with tiredness.
  const voiceText = resolved.voiceOutput
    ? ` ${voiceHint(voiceProbability(grown, sleepinessRes.sleepiness), sleepinessRes.sleepiness)}`
    : '';

  const instructionText = `${sleepinessInstruction(sleepinessRes.sleepiness)} ${BEHAVIOR_INSTRUCTION}${voiceText}`;

  return buildInjection({
    timeLabel,
    activityText,
    stateText,
    effectsText,
    scheduleText,
    instructionText,
    guardText: DATA_GUARD,
    maxChars: resolved.budgetChars,
  });
}
