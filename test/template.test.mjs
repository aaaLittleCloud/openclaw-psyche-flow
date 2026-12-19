import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TEMPLATE_FIELD_KEYS, templateFromConfig, sanitizeTemplateState,
  scheduleFromConfig, sanitizeScheduleState, mergeTemplateConfig,
} from '../src/template.ts';
import { resolveConfig } from '../src/config.ts';

test('templateFromConfig writes a v3 template with all model fields', () => {
  const t = templateFromConfig(resolveConfig({ timezone: 'UTC', initialSleepiness: 20 }));
  assert.equal(t.version, 3);
  for (const key of TEMPLATE_FIELD_KEYS) {
    assert.ok(key in t, `template missing ${key}`);
  }
  assert.equal(t.initialSleepiness, 20);
  assert.ok(t.personality);
  assert.ok(t.dynamics);
  assert.ok(t.affect);
  assert.ok(t.sleep);
  assert.ok(t.friction);
});

test('sanitizeTemplateState falls back to defaults for invalid fields', () => {
  const t = sanitizeTemplateState({ version: 3, timezone: 'not-a-zone', refreshMinutes: 999 });
  assert.ok(t.timezone);
  assert.ok(t.refreshMinutes >= 1 && t.refreshMinutes <= 60);
  assert.equal(t.version, 3);
  assert.equal(sanitizeTemplateState(null), null);
});

test('mergeTemplateConfig: admin personality wins, persisted schedule fills missing field', () => {
  const persisted = { personality: 'steady', dynamics: { joy: { baseline: 0.9 } }, timezone: 'UTC' };
  const schedule = { version: 2, items: [] };
  const merged = mergeTemplateConfig({ personality: 'reactive' }, persisted, schedule);
  assert.equal(merged.personality, 'reactive');
  assert.equal(merged.dynamics, undefined, 'stale model groups are dropped');
  assert.equal(merged.timezone, 'UTC');
  assert.deepEqual(merged.scheduleItems, []);
});

test('schedule template round-trips and sanitizes entries', () => {
  const cfg = resolveConfig({
    scheduleItems: [{ title: 'Rest', start: '22:00', end: '23:00', weekday: 1, sleepinessRate: -0.4 }],
  });
  const t = scheduleFromConfig(cfg);
  assert.equal(t.version, 2);
  const parsed = sanitizeScheduleState(t);
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].title, 'Rest');
  assert.deepEqual(sanitizeScheduleState({ version: 99, items: 'bad' }).items, []);
  assert.equal(sanitizeScheduleState('bad'), null);
});
