import { test } from 'node:test';
import assert from 'node:assert/strict';
import { templateFromConfig, sanitizeTemplateState, scheduleFromConfig, sanitizeScheduleState } from '../src/template.ts';
import { resolveConfig } from '../src/config.ts';

test('template round-trip: template fields survive serialization, and do not include scheduleItems', () => {
  const cfg = resolveConfig({
    timezone: 'UTC',
    refreshMinutes: 10,
    emotions: { categories: [{ id: 'joy', halfLifeHours: 2 }] },
    sleepinessCfg: { drainPerReplyChar: 0.05 },
    disgustCfg: { textPerChar: 0.1 },
    initialSleepiness: 40,
    randomEventsEnabled: false,
    randomEvents: [{ id: 'e1', name: 'Event', text: 'Text', cron: '0 9 * * *', probability: 0.7 }],
    scheduleItems: [{ id: 'x', title: 'Meeting', weekday: 1, start: '09:00', end: '10:00', note: '' }],
  });

  const t1 = templateFromConfig(cfg);
  const t2 = sanitizeTemplateState({
    ...t1,
    bogusField: 1,
    sleepinessCfg: { ...t1.sleepinessCfg, bogusNested: 2 },
    disgustCfg: { ...t1.disgustCfg, bogusDisgust: 2 },
  });
  assert.ok(t2, 'valid template should be accepted');
  assert.equal(t2.timezone, 'UTC');
  assert.equal(t2.refreshMinutes, 10);
  assert.equal(t2.emotions.categories.find((c) => c.id === 'joy').halfLifeHours, 2);
  assert.equal(t2.sleepinessCfg.drainPerReplyChar, 0.05);
  assert.equal(t2.disgustCfg.textPerChar, 0.1);
  assert.equal(t2.initialSleepiness, 40);
  assert.equal('bogusField' in t2, false);
  assert.equal('bogusNested' in t2.sleepinessCfg, false);
  assert.equal('bogusDisgust' in t2.disgustCfg, false);
  assert.equal(t2.randomEventsEnabled, false);
  assert.equal(t2.randomEvents.length, 1);
  assert.equal('scheduleItems' in t2, false, 'template should not contain scheduleItems (schedule is persisted separately)');
});

test('schedule round-trip: global schedule persisted independently', () => {
  const cfg = resolveConfig({ scheduleItems: [{ id: 'x', title: 'Meeting', weekday: 1, start: '09:00', end: '10:00', type: 'normal', note: '' }] });
  const s1 = scheduleFromConfig(cfg);
  const s2 = sanitizeScheduleState(s1);
  assert.ok(s2);
  assert.equal(s2.items.length, 1);
  assert.equal(s2.items[0].title, 'Meeting');
});

test('sanitizeScheduleState: non-object/invalid input → null, items cleaned', () => {
  assert.equal(sanitizeScheduleState(null), null);
  assert.equal(sanitizeScheduleState('x'), null);
  assert.equal(sanitizeScheduleState([]), null);
  const bad = sanitizeScheduleState({ items: [{ title: 'missing-fields' }] });
  assert.equal(bad.items.length, 0, 'invalid entries should be dropped');
});

test('template merge: explicit admin config wins, persisted layer only fills unset fields (restore priority)', () => {
  const pluginRaw = { whitelist: ['main'], allSessions: false, timezone: 'Asia/Shanghai', injectionMode: 'max' };
  const persisted = sanitizeTemplateState({ timezone: 'UTC', budgetChars: 3000, injectionMode: 'lean' });
  const merged = resolveConfig({ ...persisted, ...pluginRaw });
  assert.deepEqual(merged.whitelist, ['main']);
  assert.equal(merged.timezone, 'Asia/Shanghai', 'admin-explicit timezone should win over the persisted template');
  assert.equal(merged.injectionMode, 'max', 'injectionMode is global-only and cannot come from the persisted template');
  assert.equal('budgetChars' in merged, false, 'legacy budgetChars is ignored');
});

test('sanitizeTemplateState: non-object/invalid input → null', () => {
  assert.equal(sanitizeTemplateState(null), null);
  assert.equal(sanitizeTemplateState(undefined), null);
  assert.equal(sanitizeTemplateState('x'), null);
  assert.equal(sanitizeTemplateState([]), null);
});

test('admin switches do not enter template persistence (whitelist/allSessions/injectionMode always from pluginConfig)', () => {
  const cfg = resolveConfig({ whitelist: ['main'], allSessions: true, injectionMode: 'lean', timezone: 'UTC' });
  const t = templateFromConfig(cfg);
  assert.equal('whitelist' in t, false, 'template should not contain whitelist');
  assert.equal('allSessions' in t, false, 'template should not contain allSessions');
  assert.equal('injectionMode' in t, false, 'template should not contain injectionMode');
  const round = sanitizeTemplateState({ whitelist: ['evil'], allSessions: true, injectionMode: 'lean', timezone: 'UTC' });
  assert.equal('whitelist' in round, false, 'whitelist smuggled by a malicious template should also be stripped');
  assert.equal('allSessions' in round, false, 'allSessions smuggled by a malicious template should also be stripped');
  assert.equal('injectionMode' in round, false, 'injectionMode smuggled by a malicious template should also be stripped');
});

test('voice/sticker switches do not enter template persistence (agent-level, scope=agent only)', () => {
  const cfg = resolveConfig({ voiceOutput: true, stickersOutput: true, timezone: 'UTC' });
  const t = templateFromConfig(cfg);
  assert.equal('voiceOutput' in t, false, 'template should not contain voiceOutput');
  assert.equal('stickersOutput' in t, false, 'template should not contain stickersOutput');
  const round = sanitizeTemplateState({ voiceOutput: true, stickersOutput: true, timezone: 'UTC' });
  assert.equal('voiceOutput' in round, false, 'voiceOutput smuggled by a malicious template should also be stripped');
  assert.equal('stickersOutput' in round, false, 'stickersOutput smuggled by a malicious template should also be stripped');
});
