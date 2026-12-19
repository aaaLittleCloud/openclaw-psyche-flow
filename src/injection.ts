/**
 * Injection block assembly (pure rendering).
 *
 * This module ONLY renders a frozen BridgeOutput produced by the facade's single
 * step(). It NEVER advances state and NEVER re-derives intensity from logits — the old
 * intensitiesOf()/rankEmotions() "second mathematics" is gone. Intensities,
 * sleepiness and coreAffect are consumed exactly as the core produced them.
 *
 * Layout: <psyche-flow> guard → <data>[time/activity · events · schedule]</data> → mood · friction · behavior
 * → </psyche-flow>. Over budget, data shrinks schedule→events→context; mood/friction/
 * behavior drop whole; the skeleton never truncates — fail closed with empty block.
 */
import { clamp } from './utils.js';
import {
  sanitizeScheduleItems, timeInZone, currentActivity, upcoming, formatItem,
} from './schedule.js';
import { EMOTION_NAMES } from './core/index.js';
import type { EmotionId } from './core/index.js';
import { activeEvents } from './events.js';
import {
  DATA_GUARDS, LABELS, ENERGY_LINES, BEHAVIOR, OUTPUT_WINDOW, cadenceHint,
  relationBehavior,
} from './messages.js';
import { INJECTION_LIMITS, type ResolvedConfig } from './config.js';
import type { AgentState } from './types.js';
import type { BridgeOutput } from './bridge/index.js';

const clen = (s: string): number => [...s].length;

export const FLOW_OPEN_TAG = '<psyche-flow>';
export const FLOW_CLOSE_TAG = '</psyche-flow>';
export const DATA_OPEN_TAG = '<data>';
export const DATA_CLOSE_TAG = '</data>';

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

/** Mood display floor on the core's intensity scale. */
export const MOOD_DISPLAY_FLOOR = 0.22;

const NAMES = EMOTION_NAMES as Readonly<Record<EmotionId, string>>;

/**
 * Top emotions whose core intensity exceeds the display floor, at most three.
 * Consumes core.intensities directly — no logits, no re-derivation.
 */
export function moodPhrase(intensities: Readonly<Partial<Record<EmotionId, number>>>): string {
  const top = (Object.keys(intensities) as EmotionId[])
    .map((id) => ({ id, intensity: Number(intensities[id]) || 0 }))
    .filter((e) => e.intensity >= MOOD_DISPLAY_FLOOR)
    .sort((a, b) => b.intensity - a.intensity)
    .slice(0, 3);
  if (top.length === 0) return 'calm';
  return top.map((e) => `${NAMES[e.id]} ${Math.round(e.intensity * 100)}%`).join(' · ');
}

export function moodLine(intensities: Readonly<Partial<Record<EmotionId, number>>>): string {
  return `${LABELS.mood} ${moodPhrase(intensities)}.`;
}

/** Friction line: a soft description of the core's friction scalar. */
export function frictionLine(friction: unknown): string {
  const v = Number.isFinite(friction as number) ? clamp(Number(friction), 0, 100) : 0;
  if (v < 15) return '';
  const word = v < 35 ? 'mild' : v < 60 ? 'noticeable' : v < 85 ? 'strong' : 'high';
  return `${LABELS.friction} ${word}.`;
}

interface Parts {
  guardText: string; contextText: string; eventsText: string; scheduleText: string;
  moodText: string; frictionText: string; instructionText: string; maxChars: number;
}

function cutEnd(text: string, amount: number): string {
  const n = clen(text);
  const keep = n - amount;
  if (keep <= 1) return '';
  return keep >= n ? text : [...text].slice(0, keep - 1).join('') + '…';
}

export function buildInjection(p: Parts): string {
  const maxChars = Number.isFinite(p.maxChars) ? clamp(Math.floor(p.maxChars), 200, 6000) : 1200;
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

/**
 * Voice/sticker tendency from core intensity EXCESS over a neutral reference.
 * Uses the frozen intensities only; no baseline recomputation from logits.
 */
function tendencyScores(intensities: Readonly<Partial<Record<EmotionId, number>>>, sleepiness: number): { voice: number; sticker: number } {
  const ex = (id: EmotionId): number => Math.max(0, (Number(intensities[id]) || 0) - 0.14);
  const voiceRaw = clamp(
    (ex('anger') * 1.2 + ex('fear') * 0.7 + ex('joy') * 0.6 + ex('surprise') * 0.6
      + ex('sadness') * 0.55 + ex('disgust') * 0.15 + ex('trust') * 0.4 + ex('anticipation') * 0.65)
      * (60 + sleepiness / 2), 0, 100,
  );
  const stickerRaw = clamp(
    (ex('joy') * 0.9 + ex('surprise') * 0.85 + ex('trust') * 0.35 + ex('anticipation') * 0.6
      + ex('sadness') * 0.1 + ex('fear') * 0.07 + ex('anger') * 0.04 + ex('disgust') * 0.15) * 140, 0, 100,
  );
  return { voice: Math.round(voiceRaw), sticker: Math.round(stickerRaw) };
}

function outputHintText(intensities: Readonly<Partial<Record<EmotionId, number>>>, sleepiness: number, config: ResolvedConfig, slot: { voiceGain?: number; stickerGain?: number } | null): string {
  if (!config.voiceOutput && !config.stickersOutput) return '';
  const raw = tendencyScores(intensities, sleepiness);
  let voice = raw.voice * (slot?.voiceGain ?? 1);
  let sticker = raw.sticker * (slot?.stickerGain ?? 1);
  if (config.voiceOutput && config.stickersOutput && voice + sticker > 94) {
    const scale = 94 / (voice + sticker);
    voice *= scale; sticker *= scale;
  }
  const computedV = Math.min(OUTPUT_WINDOW, Math.max(0, Math.round((voice * OUTPUT_WINDOW) / 100)));
  const computedS = Math.min(OUTPUT_WINDOW, Math.max(0, Math.round((sticker * OUTPUT_WINDOW) / 100)));
  // An enabled switch must be observable: floor each channel at 1 of N so the
  // reader can tell the feature is on; mood still scales it upward from there.
  const vq = config.voiceOutput ? Math.max(1, computedV) : 0;
  const sq = config.stickersOutput ? Math.max(1, computedS) : 0;
  return cadenceHint(vq, sq, sleepiness < 35, sleepiness >= 70);
}

export function energyLine(sleepiness: unknown): string {
  return ENERGY_LINES[energyIndex(sleepiness)];
}

/** Regulation style tweak on the behavior line (expression layer only). */
function regulatedBehavior(config: ResolvedConfig, regulation: BridgeOutput['regulation']): string {
  const base = BEHAVIOR[config.injectionMode];
  if (regulation === 'suppression') return `${base} Keep emotional expression restrained and brief.`;
  if (regulation === 'reappraisal') return `${base} Describe feelings even-handedly and matter-of-fact.`;
  return base;
}

/**
 * Render from the frozen facade snapshot. Never mutates state/config, never steps.
 */
export function renderInjection(
  state: AgentState,
  config: ResolvedConfig,
  now: number,
  output: BridgeOutput,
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

  const sleepiness = output.displaySleepiness;
  const energy = ENERGY_LINES[energyIndex(sleepiness)];
  const hint = outputHintText(output.core.intensities, sleepiness, config, slot);
  // Relational guidance is expression-layer only: it changes HOW the frozen
  // inner state is rendered, never the state itself. Absent partner -> no text.
  const relText = relationBehavior(output.relation ?? null);
  const instruction = `${energy} ${regulatedBehavior(config, output.regulation)}${relText !== '' ? ` ${relText}` : ''}${hint !== '' ? ` ${hint}` : ''}`;

  return buildInjection({
    guardText: DATA_GUARDS[config.injectionMode],
    contextText, eventsText, scheduleText,
    moodText: moodLine(output.core.intensities),
    frictionText: frictionLine(output.core.state.friction),
    instructionText: instruction,
    maxChars: INJECTION_LIMITS[config.injectionMode],
  });
}
