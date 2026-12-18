import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultAgentState, sanitizeAgentState, resolveAgentState } from '../src/state.ts';
import { resolveConfig } from '../src/config.ts';

const CONFIG_FIELDS = [
  'sleepinessCfg', 'timezone', 'refreshMinutes',
  'emotionCategories', 'randomEvents', 'randomEventsEnabled', 'voiceOutput', 'stickersOutput',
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
  assert.equal('sleepinessRate' in s, false);
  assert.equal('emotionGrowth' in s, false);
});

test('defaultAgentState: schedule starts empty', () => {
  const s = defaultAgentState('s1', resolveConfig({}));
  assert.deepEqual(s.scheduleItems, []);
});

test('sanitizeAgentState: missing scheduleItems → empty; user schedule kept as-is', () => {
  const { scheduleItems: _omit, ...withoutField } = defaultAgentState('s1');
  const cleaned = sanitizeAgentState(withoutField);
  assert.equal(cleaned.scheduleItems.length, 0);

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
    voiceOutput: true,
    stickersOutput: true,
    randomEventsEnabled: false,
    // invalid scalar: should revert to unset
    refreshMinutes: 'garbage',
  };
  const cleaned = sanitizeAgentState(raw);
  assert.equal(cleaned.timezone, 'UTC');
  assert.equal(cleaned.voiceOutput, true);
  assert.equal(cleaned.stickersOutput, true);
  assert.equal(cleaned.randomEventsEnabled, false);
  assert.equal(cleaned.refreshMinutes, undefined, 'invalid refreshMinutes should revert to unset');
  // fields not provided stay unset
  assert.equal(cleaned.sleepinessCfg, undefined);
  assert.equal(cleaned.disgustCfg, undefined);
});

test('sanitizeAgentState: cleans object overrides when present (sleepinessCfg keeps only the four rates)', () => {
  const raw = { ...defaultAgentState('s1'), sleepinessCfg: { drainPerReplyChar: 0.05, idlePerHour: 9 } };
  const cleaned = sanitizeAgentState(raw);
  assert.deepEqual(cleaned.sleepinessCfg, {
    drainPerReplyChar: 0.05, voiceDrainPerChar: 0.02,
    stickerDrainPerItem: 0.01, mediaDrainPerItem: 0.5,
  }, 'unknown keys removed, missing rates filled with defaults');
  const withDisgust = sanitizeAgentState({ ...defaultAgentState('s1'), disgustCfg: { textPerChar: 0.1, bogus: 9 } });
  assert.deepEqual(withDisgust.disgustCfg, {
    textPerChar: 0.1, voicePerChar: 0.05, stickerPerItem: 0.02, mediaPerItem: 1,
  }, 'disgust rates are sanitized independently');
});

test('sanitizeAgentState: unknown fields are dropped from persisted state', () => {
  const raw = {
    ...defaultAgentState('s1'),
    bogusRate: 999,
    bogusGrowth: { joy: 0.5, calm: 0.9 },
    budgetChars: 3000, // legacy field: ignored, never resurrected
  };
  const cleaned = sanitizeAgentState(raw);
  assert.equal('bogusRate' in cleaned, false);
  assert.equal('bogusGrowth' in cleaned, false);
  assert.equal('budgetChars' in cleaned, false);
  assert.ok(Math.abs(Object.values(cleaned.emotions).reduce((a, b) => a + b, 0) - 1) < 1e-9);
});

test('resolveAgentState: unset fields fall back to global, explicit override wins', () => {
  const cfg = resolveConfig({ timezone: 'UTC', injectionMode: 'max', voiceOutput: true, stickersOutput: true });
  const s = defaultAgentState('s1', cfg);
  const r = resolveAgentState(s, cfg);
  assert.equal(r.timezone, 'UTC');
  assert.equal('injectionMode' in r, false, 'injectionMode is global-only, never an agent field');
  assert.equal(cfg.injectionMode, 'max');
  assert.equal(r.voiceOutput, true);
  assert.equal(r.stickersOutput, true);
  assert.equal(r.sleepinessCfg.drainPerReplyChar, 0.02);
  assert.equal(r.disgustCfg.textPerChar, 0.05);
  s.disgustCfg = { textPerChar: 0.1, voicePerChar: 0.05, stickerPerItem: 0.02, mediaPerItem: 1 };
  assert.equal(resolveAgentState(s, cfg).disgustCfg.textPerChar, 0.1, 'explicit disgust override wins');

  // explicit override wins over global
  s.timezone = 'Asia/Shanghai';
  s.voiceOutput = false;
  s.stickersOutput = false;
  const r2 = resolveAgentState(s, cfg);
  assert.equal(r2.timezone, 'Asia/Shanghai');
  assert.equal(r2.voiceOutput, false);
  assert.equal(r2.stickersOutput, false);
  assert.equal('injectionMode' in r2, false, 'injectionMode cannot be overridden by agent state');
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

test('sanitizeAgentState: unknown state fields are not retained', () => {
  const now = Date.now();
  const raw = {
    ...defaultAgentState('s1'),
    bogusExchange: [{ at: now, text: 'x' }],
    bogusEpoch: 7,
    bogusMood: { at: now, reason: 'x' },
    bogusUpdate: { a: 4, b: 2 },
  };
  const cleaned = sanitizeAgentState(raw);
  assert.equal('bogusExchange' in cleaned, false);
  assert.equal('bogusEpoch' in cleaned, false);
  assert.equal('bogusMood' in cleaned, false);
  assert.equal('bogusUpdate' in cleaned, false);
});

test('resolveAgentState: emotion categories fall back to global, overrides preserved', () => {
  const cfg = resolveConfig({ emotions: { categories: [{ id: 'joy', name: 'Joy', halfLifeHours: 3 }] } });
  const s = defaultAgentState('s1', cfg);
  const r = resolveAgentState(s, cfg);
  assert.equal(r.emotionCategories.find((c) => c.id === 'joy').halfLifeHours, 3);
  assert.equal(s.emotionCategories, undefined, 'still unset when not explicitly overridden');
});
