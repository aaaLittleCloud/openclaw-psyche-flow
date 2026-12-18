/**
 * PsycheFlow 1.0 — injection block assembly (pure rendering).
 *
 * This module ONLY renders state that the single step() operator already produced; it never advances or
 * mutates anything. That separation makes double advancement structurally impossible.
 *
 * Layout: <psyche-flow> guard → <data>[time/activity · events · schedule]</data> → mood · friction · behavior
 * → </psyche-flow>. The outer wrapper is the agent's own guidance; only the inner <data> is disowned by the
 * guard. Dynamic text is HTML-escaped so a forged close tag cannot break out. Over budget, data shrinks
 * schedule→events→context; mood/friction/behavior drop whole; the skeleton (guard + both flow tags) never
 * truncates — if it cannot fit, fail closed with an empty block.
 */
import { clamp } from './utils.js';
import {
  sanitizeScheduleItems, timeInZone, currentActivity, upcoming, formatItem,
} from './schedule.js';
import {
  EMOTION_NAMES, sharesOf, rankEmotions, type EmotionVector, type EmotionId,
} from './model/emotions.js';
import { activeEvents } from './events.js';
import {
  DATA_GUARDS, LABELS, ENERGY_LINES, BEHAVIOR, OUTPUT_WINDOW, cadenceHint,
} from './messages.js';
import { INJECTION_LIMITS, type ResolvedConfig } from './config.js';
import type { AgentState } from './types.js';

const clen = (s: string): number => [...s].length;

export const FLOW_OPEN_TAG = '<psyche-flow>';
export const FLOW_CLOSE_TAG = '</psyche-flow>';
export const DATA_OPEN_TAG = '<data>';
export const DATA_CLOSE_TAG = '</data>';

/** Neutralize angle brackets in dynamic data before it enters <data>. */
function escapeData(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Round down to a minutes bucket. */
export function roundTime(now: unknown, minutes: unknown): number {
  const to = Number.isFinite(now as number) ? Number(now) : 0;
  const m = Number.isFinite(minutes as number) && Number(minutes) >= 1 ? Math.floor(Number(minutes)) : 5;
  return Math.floor(to / (m * 60e3)) * (m * 60e3);
}

/** Energy line index from displayed sleepiness (0 = most tired). */
export function energyIndex(sleepiness: unknown): number {
  const v = Number.isFinite(sleepiness as number) ? clamp(Number(sleepiness), 0, 100) : 25;
  return v >= 90 ? 0 : v >= 80 ? 1 : v >= 70 ? 2 : v >= 60 ? 3 : v >= 50 ? 4
    : v >= 40 ? 5 : v >= 30 ? 6 : v >= 20 ? 7 : v >= 10 ? 8 : 9;
}

/**
 * Mood line: top emotions that meaningfully exceed the neutral 1/8 share, at most three.
 * A flat distribution reads "calm", not three spurious 13% entries.
 */
export const MOOD_DISPLAY_FLOOR = 0.18;

/** Top emotions that meaningfully exceed neutral, without the display label. */
export function moodPhrase(logits: unknown): string {
  const top = rankEmotions(logits, 3).filter((e) => e.share >= MOOD_DISPLAY_FLOOR);
  if (top.length === 0) return 'calm';
  const names = EMOTION_NAMES as Readonly<Record<EmotionId, string>>;
  return top.map((e) => `${names[e.id]} ${Math.round(e.share * 100)}%`).join(' · ');
}

export function moodLine(logits: unknown): string {
  return `${LABELS.mood} ${moodPhrase(logits)}.`;
}

/** Friction line: a soft, tier-independent description of the irritation scalar. */
export function frictionLine(irritation: unknown): string {
  const v = Number.isFinite(irritation as number) ? clamp(Number(irritation), 0, 100) : 0;
  if (v < 15) return '';
  const word = v < 35 ? 'mild' : v < 60 ? 'noticeable' : v < 85 ? 'strong' : 'high';
  return `${LABELS.friction} ${word}.`;
}

interface Parts {
  guardText: string; contextText: string; eventsText: string; scheduleText: string;
  moodText: string; frictionText: string; instructionText: string; maxChars: number;
}

/** Cut `amount` codepoints from the tail with an ellipsis; empty when ≤1 remains. */
function cutEnd(text: string, amount: number): string {
  const n = clen(text);
  const keep = n - amount;
  if (keep <= 1) return '';
  return keep >= n ? text : [...text].slice(0, keep - 1).join('') + '…';
}

/** Assemble within maxChars; never truncate the skeleton or split a structural piece. */
export function buildInjection(p: Parts): string {
  const maxChars = Number.isFinite(p.maxChars) ? clamp(Math.floor(p.maxChars), 200, 6000) : 1200;
  // 0 flow-open · 1 guard · 2 data-open · 3 context · 4 events · 5 schedule ·
  // 6 data-close · 7 mood · 8 friction · 9 instruction · 10 flow-close
  const blocks = [
    FLOW_OPEN_TAG, p.guardText, DATA_OPEN_TAG,
    escapeData(p.contextText), escapeData(p.eventsText), escapeData(p.scheduleText),
    DATA_CLOSE_TAG, p.moodText, p.frictionText, p.instructionText, FLOW_CLOSE_TAG,
  ];
  const live = (): string[] => blocks.filter((b) => b !== '');
  const size = (): number => {
    const l = live();
    return l.reduce((n, b) => n + clen(b), 0) + Math.max(0, l.length - 1) * 2;
  };
  const skeleton = clen(FLOW_OPEN_TAG) + clen(FLOW_CLOSE_TAG) + clen(p.guardText) + 4;
  if (skeleton > maxChars) return '';
  if (blocks[3] === '' && blocks[4] === '' && blocks[5] === '') { blocks[2] = ''; blocks[6] = ''; }
  const dataOrder = [5, 4, 3];
  let total = size();
  while (total > maxChars) {
    const i = dataOrder.find((idx) => blocks[idx] !== '');
    if (i !== undefined) { blocks[i] = cutEnd(blocks[i], total - maxChars); total = size(); continue; }
    if (blocks[2] !== '' || blocks[6] !== '') { blocks[2] = ''; blocks[6] = ''; total = size(); continue; }
    if (blocks[7] !== '') { blocks[7] = ''; total = size(); continue; }
    if (blocks[8] !== '') { blocks[8] = ''; total = size(); continue; }
    if (blocks[9] !== '') { blocks[9] = ''; total = size(); continue; }
    return '';
  }
  return live().join('\n\n');
}

/** Voice/sticker tendency scores → quotas within the 6-message window. */
function tendencyScores(logits: EmotionVector, sleepiness: number): { voice: number; sticker: number } {
  const s = sharesOf(logits);
  const voiceRaw = clamp(
    (s.anger * 0.9 + s.fear * 0.5 + s.joy * 0.4 + s.surprise * 0.45 + s.sadness * 0.4
      + s.disgust * 0.1 + s.trust * 0.3 + s.anticipation * 0.5) * (50 + sleepiness / 2), 0, 100,
  );
  const stickerRaw = clamp(
    (s.joy * 0.51 + s.surprise * 0.49 + s.trust * 0.2 + s.anticipation * 0.35
      + s.sadness * 0.06 + s.fear * 0.04 + s.anger * 0.02 + s.disgust * 0.1) * 100, 0, 100,
  );
  return { voice: Math.round(voiceRaw), sticker: Math.round(stickerRaw) };
}

function outputHintText(logits: EmotionVector, sleepiness: number, config: ResolvedConfig, slot: { voiceGain?: number; stickerGain?: number } | null): string {
  if (!config.voiceOutput && !config.stickersOutput) return '';
  const raw = tendencyScores(logits, sleepiness);
  let voice = raw.voice * (slot?.voiceGain ?? 1);
  let sticker = raw.sticker * (slot?.stickerGain ?? 1);
  if (config.voiceOutput && config.stickersOutput && voice + sticker > 94) {
    const scale = 94 / (voice + sticker);
    voice *= scale; sticker *= scale;
  }
  const vq = config.voiceOutput ? Math.min(OUTPUT_WINDOW, Math.max(0, Math.round((voice * OUTPUT_WINDOW) / 100))) : 0;
  const sq = config.stickersOutput ? Math.min(OUTPUT_WINDOW, Math.max(0, Math.round((sticker * OUTPUT_WINDOW) / 100))) : 0;
  return cadenceHint(vq, sq, sleepiness < 35, sleepiness >= 70);
}

/** Energy line index (exported for commands). */
export function energyLine(sleepiness: unknown): string {
  return ENERGY_LINES[energyIndex(sleepiness)];
}

/**
 * Render from already-stepped state. `sleepiness` is the displayed value (S + circadian) and
 * `logits`/`irritation` come from the same step result. Never mutates state or config.
 */
export function renderInjection(
  state: AgentState,
  config: ResolvedConfig,
  now: number,
  logits: EmotionVector,
  sleepiness: number,
  irritation: number,
): string {
  const items = sanitizeScheduleItems([...config.scheduleItems, ...state.scheduleItems]);
  const zone = config.timezone;
  const to = Number.isFinite(now) ? now : Date.now();
  const t = timeInZone(roundTime(to, config.refreshMinutes), zone);

  const caNow = currentActivity(items, to, zone);
  const slot = caNow.kind === 'item' ? caNow.item : null;
  const contextText = `It is ${t.weekdayName} ${t.hhmm} (${zone}). ${LABELS.activity} ${
    caNow.kind === 'item' ? formatItem(caNow.item) : 'free time now.'
  }`;

  const effects = activeEvents(state, to);
  const eventsText = effects.length > 0 ? `${LABELS.events} ${effects.map((e) => e.text).join('; ')}` : '';
  const upToday = upcoming(items, to, zone, 5).filter((u) => u.label === 'Today');
  const scheduleText = upToday.length > 0
    ? `${LABELS.schedule} ${upToday.map((u) => formatItem(u.item)).join('; ')}`
    : `${LABELS.schedule} nothing scheduled for the rest of today.`;

  const energy = ENERGY_LINES[energyIndex(sleepiness)];
  const hint = outputHintText(logits, sleepiness, config, slot);
  const instruction = `${energy} ${BEHAVIOR[config.injectionMode]}${hint !== '' ? ` ${hint}` : ''}`;

  return buildInjection({
    guardText: DATA_GUARDS[config.injectionMode],
    contextText, eventsText, scheduleText,
    moodText: moodLine(logits),
    frictionText: frictionLine(irritation),
    instructionText: instruction,
    maxChars: INJECTION_LIMITS[config.injectionMode],
  });
}
