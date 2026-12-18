/**
 * openclaw-psyche-flow — injection block assembly.
 *
 * Output order: guard → <psyche-flow> open → [context → events → schedule] inside <data> → </data> close
 * → mood → instruction → </psyche-flow> close. Two nested boundaries: the outer flow wrapper holds the
 * whole guidance stream; the inner <data> holds untrusted free text and is the only scope the guard
 * disowns. Mood and instruction sit OUTSIDE <data>, so the guard never negates them. Dynamic text is
 * HTML-escaped so a forged closing tag cannot break out. Over budget, shrink data in this order:
 * schedule → events → context; if the data region empties, drop its wrapper pair; then drop mood, then
 * the whole instruction (never a half-sentence). Guard and flow tags are never truncated: if they
 * cannot fit, an empty block is returned and the caller logs an error. Separators are counted exactly;
 * length is measured by codepoints. Pure, no mutation.
 */
import { clamp } from './utils.js';
import {
  sanitizeScheduleItems, timeInZone, currentActivity, upcoming, formatItem,
} from './schedule.js';
import { topEmotions } from './emotions.js';
import { advanceEmotionState } from './advance.js';
import { advanceSleepiness } from './energy.js';
import { activeEvents } from './events.js';
import { resolveAgentState } from './state.js';
import { voiceProbability, stickerProbability, COMBINED_SCORE_CAP } from './voice.js';
import {
  SLEEPINESS_INSTRUCTIONS, BEHAVIOR_INSTRUCTIONS, DATA_GUARDS, LABELS, outputHint, outputQuota,
} from './prompts.js';
import type { AgentState } from './types.js';
import { INJECTION_LIMITS, type ResolvedConfig } from './config.js';

const clen = (s: string): number => [...s].length;

/** Structural wrappers. Flow holds the whole guidance stream; data holds only untrusted free text. */
export const FLOW_OPEN_TAG = '<psyche-flow>';
export const FLOW_CLOSE_TAG = '</psyche-flow>';
export const DATA_OPEN_TAG = '<data>';
export const DATA_CLOSE_TAG = '</data>';

/**
 * Neutralize angle brackets in dynamic data before it enters the <data> region. Without this, a
 * schedule note or event text containing `</data>` or `</psyche-flow>` could forge a close tag and
 * break out. `&` first so the escapes themselves are not re-escaped. Applied only in injection, so
 * the stored value stays verbatim (views and tools still show the original text).
 */
function escapeDataText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Round down to a minutes bucket (invalid minutes → 5). */
export function roundTime(now: unknown, minutes: unknown): number {
  const to = Number.isFinite(now as number) ? Number(now) : 0;
  const m = Number.isFinite(minutes as number) && Number(minutes) >= 1 ? Math.floor(Number(minutes)) : 5;
  return Math.floor(to / (m * 60e3)) * (m * 60e3);
}

/** Drop `amount` characters from the tail; '…' replaces the kept tail. Empty when ≤1 char remains. */
function cutEnd(text: string, amount: number): string {
  const n = clen(text);
  const keep = n - amount;
  if (keep <= 1) return '';
  return keep >= n ? text : [...text].slice(0, keep - 1).join('') + '…';
}

/** Sleepiness 10-level soft guidance, one level per 10 points. */
export function sleepinessInstruction(s: unknown): string {
  const v = Number.isFinite(s as number) ? clamp(Number(s), 0, 100) : 25;
  const idx = v >= 90 ? 0 : v >= 80 ? 1 : v >= 70 ? 2 : v >= 60 ? 3 : v >= 50 ? 4
    : v >= 40 ? 5 : v >= 30 ? 6 : v >= 20 ? 7 : v >= 10 ? 8 : 9;
  return SLEEPINESS_INSTRUCTIONS[idx];
}

interface InjectionParts {
  guardText: string;
  contextText: string;
  moodText: string;
  eventsText: string;
  scheduleText: string;
  instructionText: string;
  maxChars: number;
}

/**
 * Assemble the injection within `maxChars` (internal clamp 200..6000; live callers pass a tier limit).
 * One outer <psyche-flow> holds the whole stream; an inner <data> holds only untrusted free text and is
 * the sole scope the guard disowns. Guard and both flow tags are structural and never truncated: if
 * that skeleton cannot fit, fail closed with an empty block (the caller logs an error). The data blocks
 * are HTML-escaped; over budget they shrink schedule → events → context, then the empty <data> pair is
 * dropped. Mood and the behavior instruction sit outside <data>, are kept whole, and drop as single
 * pieces only after the data region is gone — never a half-sentence. No pre-allocation, no final hard cut.
 */
export function buildInjection(p: InjectionParts): string {
  const maxChars = Number.isFinite(p.maxChars) ? clamp(Math.floor(p.maxChars), 200, 6000) : 1200;
  // index: 0 flow open · 1 guard · 2 data open · 3 context · 4 events · 5 schedule ·
  //        6 data close · 7 mood · 8 instruction · 9 flow close
  const blocks = [
    FLOW_OPEN_TAG,
    p.guardText,
    DATA_OPEN_TAG,
    escapeDataText(p.contextText),
    escapeDataText(p.eventsText),
    escapeDataText(p.scheduleText),
    DATA_CLOSE_TAG,
    p.moodText,
    p.instructionText,
    FLOW_CLOSE_TAG,
  ];
  const live = (): string[] => blocks.filter((b) => b !== '');
  const size = (): number => {
    const list = live();
    return list.reduce((n, b) => n + clen(b), 0) + Math.max(0, list.length - 1) * 2;
  };
  // Skeleton = flow tags + guard, all structural. Fail closed before emitting any unguarded data.
  const skeleton = clen(FLOW_OPEN_TAG) + clen(FLOW_CLOSE_TAG) + clen(p.guardText) + 4;
  if (skeleton > maxChars) return '';
  // An empty data region never emits an empty <data> pair.
  if (blocks[3] === '' && blocks[4] === '' && blocks[5] === '') {
    blocks[2] = '';
    blocks[6] = '';
  }
  // Shrink untrusted data first (schedule → events → context) by the exact overflow. Mood and the
  // instruction are kept whole: only after the data region is gone are they dropped as single pieces.
  const dataOrder = [5, 4, 3];
  let total = size();
  while (total > maxChars) {
    const i = dataOrder.find((idx) => blocks[idx] !== '');
    if (i !== undefined) {
      blocks[i] = cutEnd(blocks[i], total - maxChars);
      total = size();
      continue;
    }
    // Data region emptied → drop its now-empty wrapper pair.
    if (blocks[2] !== '' || blocks[6] !== '') {
      blocks[2] = '';
      blocks[6] = '';
      total = size();
      continue;
    }
    if (blocks[7] !== '') { blocks[7] = ''; total = size(); continue; } // mood whole
    if (blocks[8] !== '') { blocks[8] = ''; total = size(); continue; } // instruction whole
    return ''; // skeleton cannot fit → fail closed
  }
  return live().join('\n\n');
}

/**
 * Assemble the full injection block (the single entry for before_prompt_build). Internally advances
 * the emotion distribution / sleepiness (snapshot, not persisted); output is always ≤ the global
 * injectionMode limit; pure: does not mutate the passed state. Other config-override fields fall
 * back to global config via resolveAgentState.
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
    resolved.emotionCategories, state.emotions, state.updatedAt, to,
  );
  // Sleepiness is settled to `to` by the active slot's rate (mirroring advance.ts), else held. In
  // the live hook path advanceAgentState has already anchored sleepinessAt to now, so dt = 0 here
  // and this is a no-op — no double advance. Standalone callers still get the settling.
  let sleepiness = state.sleepiness;
  if (slot) {
    const dtHours = to > state.sleepinessAt ? (to - state.sleepinessAt) / 3600e3 : 0;
    sleepiness = advanceSleepiness(state.sleepiness, slot.sleepinessRate ?? 0, dtHours);
  }

  const t = timeInZone(roundTime(to, resolved.refreshMinutes), zone);
  const contextText = `It is ${t.weekdayName} ${t.hhmm} (${zone}). ${LABELS.activity} ${
    caNow.kind === 'item' ? formatItem(caNow.item) : 'free time now.'
  }`;

  const catNames: Record<string, string> = Object.fromEntries(
    resolved.emotionCategories.map((c) => [c.id, c.name]),
  );
  // Top non-calm emotions at ≥5% only — weak residual/emotions below the display floor are dropped,
  // so long decay tails never show as noise; calm percentages are never shown.
  const top = topEmotions(grown, 3, catNames, ['calm']).filter((e) => e.percent >= 5);
  const moodText = top.length > 0
    ? `${LABELS.mood} ${top.map((e) => `${e.name} ${e.percent}%`).join(' · ')}.`
    : `${LABELS.mood} calm.`;

  const effects = activeEvents(state, to);
  const eventsText = effects.length > 0 ? `${LABELS.events} ${effects.map((e) => e.text).join('; ')}` : '';

  const upToday = upcoming(items, to, zone, 5).filter((u) => u.label === 'Today');
  const scheduleText = upToday.length > 0
    ? `${LABELS.schedule} ${upToday.map((u) => formatItem(u.item)).join('; ')}`
    : `${LABELS.schedule} nothing scheduled for the rest of today.`;

  // Voice and stickers use complementary scores (effort-saving vs social) from the settled state.
  // An active slot's voiceGain/stickerGain (0..2, default 1) scales each score. When both media are
  // on, the two scores must stay ≤ COMBINED_SCORE_CAP (94) so their rounded quotas sum to ≤ 6;
  // if gains push the pair past it, scale both back proportionally (preserving their ratio).
  // Each quota is how many of the next 6 messages should carry that medium. Both zero → no hint.
  let voiceScore = voiceProbability(grown, sleepiness) * (slot?.voiceGain ?? 1);
  let stickerScore = stickerProbability(grown) * (slot?.stickerGain ?? 1);
  if (resolved.voiceOutput && resolved.stickersOutput && voiceScore + stickerScore > COMBINED_SCORE_CAP) {
    const scale = COMBINED_SCORE_CAP / (voiceScore + stickerScore);
    voiceScore *= scale;
    stickerScore *= scale;
  }
  const voiceQuota = resolved.voiceOutput ? outputQuota(voiceScore) : 0;
  const stickerQuota = resolved.stickersOutput ? outputQuota(stickerScore) : 0;
  const hint = outputHint(voiceQuota, stickerQuota, sleepiness);
  const outputText = hint !== '' ? ` ${hint}` : '';

  const instructionText = `${sleepinessInstruction(sleepiness)} ${BEHAVIOR_INSTRUCTIONS[config.injectionMode]}${outputText}`;

  return buildInjection({
    guardText: DATA_GUARDS[config.injectionMode],
    contextText,
    moodText,
    eventsText,
    scheduleText,
    instructionText,
    maxChars: INJECTION_LIMITS[config.injectionMode],
  });
}
