/**
 * PsycheFlow 1.1 — validation for `psyche_config_set` patches.
 *
 * Keeps tool dispatch thin: this module owns the whitelist of editable fields, strict type/range
 * checks, persona expansion and random-event validation, and returns one ready-to-apply patch.
 */
import { EMOTION_IDS } from './model/emotions.js';
import { PERSONA_IDS, expandPersona } from './model/personas.js';
import { ensureEventIds, sanitizeEvents, validateEventEntry, validateEventGroups } from './events.js';
import { isValidTimezone } from './schedule.js';

const ALLOWED_KEYS = [
  'persona', 'timezone', 'refreshMinutes', 'randomEventsEnabled', 'randomEvents',
  'dynamics', 'sleepinessCfg', 'irritationCfg', 'initialSleepiness',
  'sleepiness', 'irritation', 'voiceOutput', 'stickersOutput',
] as const;

export interface ConfigPatchValidation {
  filtered: Record<string, unknown>;
  ignored: string[];
  error?: string;
}

/** Validate one patch; `maxEntries` caps an inline randomEvents array. Never throws. */
export function validateConfigPatch(raw: unknown, maxEntries = 50): ConfigPatchValidation {
  const filtered: Record<string, unknown> = {};
  const ignored: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { filtered, ignored, error: 'patch must be an object' };
  }
  const patch = raw as Record<string, unknown>;
  for (const key of Object.keys(patch)) {
    if ((ALLOWED_KEYS as readonly string[]).includes(key)) filtered[key] = patch[key];
    else ignored.push(key);
  }
  if (Object.keys(filtered).length === 0) {
    return { filtered, ignored, error: ignored.length > 0 ? `No modifiable fields (unknown keys: ${ignored.join(', ')})` : 'patch must not be empty' };
  }

  const invalid = (key: string, value: unknown, expected: string): string =>
    `Invalid ${key}: ${JSON.stringify(value)}; expected ${expected}`;
  const numberField = (key: string, value: unknown, lo: number, hi: number): string | null =>
    (typeof value === 'number' && Number.isFinite(value) && value >= lo && value <= hi)
      ? null : invalid(key, value, `a number in ${lo}..${hi}`);
  const boolField = (key: string, value: unknown): string | null =>
    typeof value === 'boolean' ? null : invalid(key, value, 'a boolean');

  if ('persona' in filtered) {
    if (typeof filtered.persona !== 'string' || !(PERSONA_IDS as readonly string[]).includes(filtered.persona)) {
      return { filtered, ignored, error: invalid('persona', filtered.persona, `one of ${PERSONA_IDS.join(', ')}`) };
    }
  }
  // A persona supplies the three temperament groups; explicit groups in the same patch win.
  Object.assign(filtered, expandPersona(filtered));

  for (const [key, [lo, hi]] of Object.entries({
    refreshMinutes: [1, 60], sleepiness: [0, 100], irritation: [0, 100], initialSleepiness: [0, 100],
  })) {
    if (!(key in filtered)) continue;
    const err = numberField(key, filtered[key], lo, hi);
    if (err) return { filtered, ignored, error: err };
  }
  for (const key of ['randomEventsEnabled', 'voiceOutput', 'stickersOutput']) {
    if (!(key in filtered)) continue;
    const err = boolField(key, filtered[key]);
    if (err) return { filtered, ignored, error: err };
  }
  if ('timezone' in filtered && !isValidTimezone(filtered.timezone)) {
    return { filtered, ignored, error: invalid('timezone', filtered.timezone, 'an IANA name such as Asia/Shanghai or UTC') };
  }

  if ('randomEvents' in filtered) {
    const events = filtered.randomEvents;
    if (!Array.isArray(events)) {
      return { filtered, ignored, error: invalid('randomEvents', events, 'an array of events; use psyche_event_set to edit events') };
    }
    if (events.length > maxEntries) {
      return { filtered, ignored, error: invalid('randomEvents', `${events.length} entries`, `at most ${maxEntries} events`) };
    }
    const problems: string[] = [];
    const cleaned: unknown[] = [];
    const ids = new Set<string>();
    for (const [i, rawEvent] of ensureEventIds(events).entries()) {
      const v = validateEventEntry(rawEvent, false);
      if (!v.ok) { problems.push(`randomEvents[${i}]: ${v.error}`); continue; }
      const id = v.entry?.id as string;
      if (ids.has(id)) { problems.push(`randomEvents[${i}]: duplicate id "${id}"`); continue; }
      ids.add(id);
      const item = sanitizeEvents([v.entry])[0];
      if (!item) { problems.push(`randomEvents[${i}]: invalid after sanitize`); continue; }
      cleaned.push(item);
    }
    if (problems.length > 0) return { filtered, ignored, error: problems.join('; ') };
    const groups = validateEventGroups(cleaned);
    if (groups) return { filtered, ignored, error: groups.error || 'Random event exclusive group probability sum exceeds 1' };
    filtered.randomEvents = cleaned;
  }

  const rateCfg = (key: string, fields: ReadonlyArray<readonly [string, number]>): string | null => {
    if (!(key in filtered)) return null;
    const value = filtered[key];
    if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid(key, value, 'an object of numeric rates');
    for (const [field, hi] of fields) {
      if (field in value) {
        const err = numberField(`${key}.${field}`, (value as Record<string, unknown>)[field], 0, hi);
        if (err) return err;
      }
    }
    return null;
  };
  let err = rateCfg('sleepinessCfg', [
    ['drainPerChar', 1], ['voiceDrainPerChar', 1], ['stickerDrainPerItem', 20], ['mediaDrainPerItem', 20],
    ['circadianAmplitude', 30], ['circadianPeakHour', 23], ['baselinePressureRate', 1],
  ]);
  if (err) return { filtered, ignored, error: err };
  err = rateCfg('irritationCfg', [
    ['textPerChar', 1], ['voicePerChar', 1], ['stickerPerItem', 20], ['mediaPerItem', 20], ['halfLifeHours', 720],
  ]);
  if (err) return { filtered, ignored, error: err };

  if ('dynamics' in filtered) {
    const d = filtered.dynamics;
    if (!d || typeof d !== 'object' || Array.isArray(d)) {
      return { filtered, ignored, error: invalid('dynamics', d, 'an object keyed by emotion id') };
    }
    for (const [id, val] of Object.entries(d as Record<string, unknown>)) {
      if (!(EMOTION_IDS as readonly string[]).includes(id)) {
        return { filtered, ignored, error: invalid('dynamics key', id, `one of ${EMOTION_IDS.join(', ')}`) };
      }
      if (!val || typeof val !== 'object' || Array.isArray(val)) {
        return { filtered, ignored, error: invalid(`dynamics.${id}`, val, 'an object') };
      }
      const v = val as Record<string, unknown>;
      if ('baseline' in v) {
        const e = numberField(`dynamics.${id}.baseline`, v.baseline, 0.001, 1);
        if (e) return { filtered, ignored, error: e };
      }
      if ('halfLifeHours' in v) {
        const e = numberField(`dynamics.${id}.halfLifeHours`, v.halfLifeHours, 0.1, 720);
        if (e) return { filtered, ignored, error: e };
      }
    }
  }
  return { filtered, ignored };
}
