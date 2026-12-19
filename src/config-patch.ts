/**
 * Validation for `psyche_config_set` patches.
 *
 * Model fields now carry the CORE's names (personality / dynamics / affect /
 * sleep / friction). Old names (persona/affectCfg/sleepinessCfg/irritationCfg,
 * plus the direct state writes sleepiness/irritation) are REJECTED — direct
 * state writes are gone; state changes go only through psyche_feel / events.
 * Deep numeric validation of the model groups is delegated to the core's own
 * sanitizers at resolve time; here we enforce shapes and ranges of the patch.
 */
import { EMOTION_IDS, normalizeBigFive } from './core/index.js';
import { ensureEventIds, sanitizeEvents, validateEventEntry, validateEventGroups } from './events.js';
import { isValidTimezone } from './schedule.js';

const ALLOWED_KEYS = [
  'personality', 'timezone', 'refreshMinutes', 'randomEventsEnabled', 'randomEvents',
  'dynamics', 'affect', 'sleep', 'friction', 'initialSleepiness',
  'voiceOutput', 'stickersOutput',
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

  for (const [key, [lo, hi]] of Object.entries({
    refreshMinutes: [1, 60], initialSleepiness: [0, 100],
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

  if ('personality' in filtered) {
    const p = filtered.personality;
    const profiles = ['balanced', 'resilient', 'reactive', 'steady', 'sensitive'];
    const isProfile = typeof p === 'string' && profiles.includes(p);
    const isVector = !!p && typeof p === 'object' && !Array.isArray(p);
    if (isProfile) {
      // Keep the profile name; the core expands it to a full Big-Five vector.
    } else if (isVector) {
      const vec = normalizeBigFive(p);
      const dims = ['openness', 'conscientiousness', 'extraversion', 'agreeableness', 'neuroticism'];
      const missing = dims.filter((d) => vec[d] === undefined);
      if (missing.length > 0) {
        return { filtered, ignored, error: invalid('personality', p, `all five dimensions (missing: ${missing.join(', ')})`) };
      }
      for (const d of dims) {
        const v = vec[d];
        if (typeof v !== 'number' || !Number.isFinite(v) || v < -1 || v > 1) {
          return { filtered, ignored, error: invalid(`personality.${d}`, v, 'a number in -1..1') };
        }
      }
      filtered.personality = Object.fromEntries(dims.map((d) => [d, vec[d]]));
    } else {
      return { filtered, ignored, error: invalid('personality', p, `a profile name (${profiles.join(', ')}) or an object with O, C, E, A, N`) };
    }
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

  // Model groups: object-of-numbers shape checks. The core sanitizer clamps ranges.
  const rateGroup = (key: string): string | null => {
    if (!(key in filtered)) return null;
    const value = filtered[key];
    if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid(key, value, 'an object');
    for (const [field, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v !== 'number' || !Number.isFinite(v)) return invalid(`${key}.${field}`, v, 'a finite number');
    }
    return null;
  };
  for (const key of ['affect', 'sleep', 'friction']) {
    const err = rateGroup(key);
    if (err) return { filtered, ignored, error: err };
  }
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
    }
  }
  return { filtered, ignored };
}
