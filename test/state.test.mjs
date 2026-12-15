import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultAgentState, sanitizeAgentState, resolveAgentState } from '../src/state.ts';
import { resolveConfig } from '../src/config.ts';

const CONFIG_FIELDS = [
  'sleepinessCfg', 'timezone', 'budgetChars', 'refreshMinutes',
  'emotionCategories', 'randomEvents', 'randomEventsEnabled', 'voiceOutput',
];

test('defaultAgentState: config-override fields are all unset (not persisted)', () => {
  const s = defaultAgentState('s1', resolveConfig({}));
  for (const k of CONFIG_FIELDS) {
    assert.equal(s[k], undefined, `${k} should be unset`);
  }
  // runtime fields still present
  assert.equal(s.agentId, 's1');
  assert.equal(typeof s.emotions.calm, 'number');
  assert.equal(Array.isArray(s.scheduleItems), true);
  assert.equal(s.scheduleItems.length, 0, 'schedule starts empty — no built-in type table');
  assert.equal(s.sleepinessRate, 0, 'sleepiness rate starts at 0 (steady) until the agent reports one');
  assert.deepEqual(s.emotionGrowth, {}, 'emotion growth rates start empty');
});

test('defaultAgentState: schedule starts empty (sleepiness recovery is model-driven, not a built-in entry)', () => {
  const s = defaultAgentState('s1', resolveConfig({}));
  assert.deepEqual(s.scheduleItems, []);
});

test('sanitizeAgentState: missing scheduleItems → empty; user schedule kept as-is', () => {
  const { scheduleItems: _omit, ...withoutField } = defaultAgentState('s1');
  const cleaned = sanitizeAgentState(withoutField);
  assert.equal(cleaned.scheduleItems.length, 0, 'no default sleep re-added');

  const withEntry = { ...defaultAgentState('s1'), scheduleItems: [{ id: 'w', title: 'Work', weekday: 1, start: '09:00', end: '18:00' }] };
  const cleanedWork = sanitizeAgentState(withEntry);
  assert.equal(cleanedWork.scheduleItems.length, 1, 'user schedule kept as-is');
  assert.ok(cleanedWork.scheduleItems.some((i) => i.id === 'w'));
});

test('sanitizeAgentState: does not write config fields when not explicitly overridden (stays unset)', () => {
  const s = defaultAgentState('s1');
  const cleaned = sanitizeAgentState(s);
  for (const k of CONFIG_FIELDS) assert.equal(cleaned[k], undefined, `${k} should stay unset`);
});

test('sanitizeAgentState: keeps and cleans explicit overrides; invalid scalar reverts to unset', () => {
  const raw = {
    ...defaultAgentState('s1'),
    timezone: 'UTC',
    budgetChars: 3000,
    voiceOutput: true,
    randomEventsEnabled: false,
    // invalid scalar: should revert to unset
    refreshMinutes: 'garbage',
  };
  const cleaned = sanitizeAgentState(raw);
  assert.equal(cleaned.timezone, 'UTC');
  assert.equal(cleaned.budgetChars, 3000);
  assert.equal(cleaned.voiceOutput, true);
  assert.equal(cleaned.randomEventsEnabled, false);
  assert.equal(cleaned.refreshMinutes, undefined, 'invalid refreshMinutes should revert to unset');
  // fields not provided stay unset
  assert.equal(cleaned.sleepinessCfg, undefined);
});

test('sanitizeAgentState: cleans object overrides when present (sleepinessCfg keeps only drainPerReplyChar)', () => {
  const raw = { ...defaultAgentState('s1'), sleepinessCfg: { drainPerReplyChar: 0.05, idlePerHour: 9 } };
  const cleaned = sanitizeAgentState(raw);
  assert.deepEqual(cleaned.sleepinessCfg, { drainPerReplyChar: 0.05 }, 'unknown keys removed');
});

test('sanitizeAgentState: sleepinessRate clamped ±20, emotionGrowth keeps only 8 keys 0..1 and drops calm', () => {
  const raw = {
    ...defaultAgentState('s1'),
    sleepinessRate: 999,
    emotionGrowth: { joy: 0.5, calm: 0.9, junk: 3, anger: -1, surprise: 2, sadness: 'x' },
  };
  const cleaned = sanitizeAgentState(raw);
  assert.equal(cleaned.sleepinessRate, 20, 'rate clamped to +20/h');
  assert.equal(sanitizeAgentState({ ...defaultAgentState('s1'), sleepinessRate: -999 }).sleepinessRate, -20);
  assert.equal(sanitizeAgentState({ ...defaultAgentState('s1'), sleepinessRate: 'x' }).sleepinessRate, 0);
  assert.deepEqual(cleaned.emotionGrowth, { joy: 0.5, anger: 0, surprise: 1 });
});

test('resolveAgentState: unset fields fall back to global, explicit override wins', () => {
  const cfg = resolveConfig({ timezone: 'UTC', budgetChars: 2000, voiceOutput: true });
  const s = defaultAgentState('s1', cfg);
  const r = resolveAgentState(s, cfg);
  assert.equal(r.timezone, 'UTC');
  assert.equal(r.budgetChars, 2000);
  assert.equal(r.voiceOutput, true);
  assert.equal(r.sleepinessCfg.drainPerReplyChar, 0.01);

  // explicit override wins over global
  s.timezone = 'Asia/Shanghai';
  s.voiceOutput = false;
  const r2 = resolveAgentState(s, cfg);
  assert.equal(r2.timezone, 'Asia/Shanghai');
  assert.equal(r2.voiceOutput, false);
  assert.equal(r2.budgetChars, 2000, 'unoverridden fields still fall back to global');
});

test('resolveAgentState: does not mutate the input state (shallow copy)', () => {
  const cfg = resolveConfig({});
  const s = defaultAgentState('s1', cfg);
  const r = resolveAgentState(s, cfg);
  assert.notEqual(r, s);
  assert.equal(s.timezone, undefined, 'the unset fields of the input state are not written back');
  assert.equal(r.timezone, cfg.timezone, 'falls back to system timezone when timezone unset');
});

test('resolveConfig: defaults to the system timezone when unset, explicit config wins', () => {
  const sys = Intl.DateTimeFormat().resolvedOptions().timeZone;
  assert.equal(resolveConfig({}).timezone, sys);
  assert.equal(resolveConfig({ timezone: 'Asia/Shanghai' }).timezone, 'Asia/Shanghai');
  assert.equal(resolveConfig({ timezone: 'not-a-zone' }).timezone, sys, 'invalid timezone falls back to system timezone');
});

test('sanitizeAgentState round-trip: unset state stays unset after reload', () => {
  const s = defaultAgentState('s1');
  const persisted = JSON.parse(JSON.stringify(sanitizeAgentState(s)));
  assert.equal(persisted.timezone, undefined);
  const reloaded = sanitizeAgentState(persisted);
  for (const k of CONFIG_FIELDS) assert.equal(reloaded[k], undefined, `${k} should stay unset`);
});

test('sanitizeAgentState: removed background-inference fields are not retained', () => {
  const now = Date.now();
  const raw = {
    ...defaultAgentState('s1'),
    pendingExchange: [{ at: now, text: 'old dialogue' }],
    resetEpoch: 7,
    lastMoodUpdate: { at: now, reason: 'old' },
    emotionUpdate: { minTurns: 4, debounceMinutes: 2 },
  };
  const cleaned = sanitizeAgentState(raw);
  assert.equal('pendingExchange' in cleaned, false, 'pendingExchange dropped');
  assert.equal('resetEpoch' in cleaned, false, 'resetEpoch dropped');
  assert.equal('lastMoodUpdate' in cleaned, false, 'lastMoodUpdate dropped');
  assert.equal('emotionUpdate' in cleaned, false, 'emotionUpdate dropped');
});

test('sanitizeAgentState: moodHistory cleaned newest-first and bounded to 10', () => {
  const now = Date.now();
  const history = Array.from({ length: 12 }, (_, i) => ({ at: now + i, reason: `r${i}` }));
  history.push({ at: 0, reason: 'invalid' });
  const cleaned = sanitizeAgentState({ ...defaultAgentState('s1'), moodHistory: history });
  assert.equal(cleaned.moodHistory.length, 10);
  assert.equal(cleaned.moodHistory[0].reason, 'r11', 'newest first');
  assert.equal(cleaned.moodHistory.some((m) => m.reason === 'invalid'), false);
});

test('resolveAgentState: emotion categories fall back to global, overrides preserved', () => {
  const cfg = resolveConfig({ emotions: { categories: [{ id: 'joy', name: 'Joy', halfLifeHours: 3 }] } });
  const s = defaultAgentState('s1', cfg);
  const r = resolveAgentState(s, cfg);
  assert.equal(r.emotionCategories.find((c) => c.id === 'joy').halfLifeHours, 3);
  assert.equal(s.emotionCategories, undefined, 'still unset when not explicitly overridden');
});
