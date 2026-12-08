import { test } from 'node:test';
import assert from 'node:assert/strict';
import { templateFromConfig, sanitizeTemplateState } from '../src/template.ts';
import { resolveConfig } from '../src/config.ts';

test('template round-trip：模板字段与全局日程跨序列化保真', () => {
  const cfg = resolveConfig({
    timezone: 'UTC',
    budgetChars: 2000,
    refreshMinutes: 10,
    emotions: { categories: [{ id: 'joy', baseline: 0.9, halfLifeHours: 2 }] },
    sleepinessCfg: { drainPerReplyChar: 0.05, idlePerHour: 3 },
    initialSleepiness: 40,
    scheduleTypes: [{ id: 'work', sleepinessPerHour: 3 }],
    randomEventsEnabled: false,
    randomEvents: [{ id: 'e1', name: '事件', text: '文案', cron: '0 9 * * *', probability: 0.7 }],
    scheduleItems: [{ id: 'x', title: '开会', weekday: 1, start: '09:00', end: '10:00', type: 'normal', note: '' }],
  });

  const t1 = templateFromConfig(cfg);
  const t2 = sanitizeTemplateState(t1);
  assert.ok(t2, '合法模板应被接受');
  assert.equal(t2.timezone, 'UTC');
  assert.equal(t2.budgetChars, 2000);
  assert.equal(t2.refreshMinutes, 10);
  assert.equal(t2.emotions.categories.find((c) => c.id === 'joy').baseline, 0.9);
  assert.equal(t2.sleepinessCfg.drainPerReplyChar, 0.05);
  assert.equal(t2.initialSleepiness, 40);
  assert.equal(t2.scheduleTypes.find((c) => c.id === 'work').sleepinessPerHour, 3);
  assert.equal(t2.randomEventsEnabled, false);
  assert.equal(t2.randomEvents.length, 1);
  assert.equal(t2.scheduleItems.length, 1);
});

test('template 叠加：whitelist/defaultAgentId 恒来自 pluginConfig，模板字段来自持久化层', () => {
  const pluginRaw = { whitelist: ['main'], defaultAgentId: 'main', allSessions: false, timezone: 'Asia/Shanghai' };
  const persisted = sanitizeTemplateState({ timezone: 'UTC', budgetChars: 3000 });
  const merged = resolveConfig({ ...pluginRaw, ...persisted });
  assert.deepEqual(merged.whitelist, ['main']);
  assert.equal(merged.defaultAgentId, 'main');
  assert.equal(merged.timezone, 'UTC');
  assert.equal(merged.budgetChars, 3000);
});

test('sanitizeTemplateState：非对象/非法输入回 null', () => {
  assert.equal(sanitizeTemplateState(null), null);
  assert.equal(sanitizeTemplateState(undefined), null);
  assert.equal(sanitizeTemplateState('x'), null);
  assert.equal(sanitizeTemplateState([]), null);
});

test('管理员开关不进模板持久化（allowSharedSchedule/allowTemplateWrites 恒来自 pluginConfig）', () => {
  const cfg = resolveConfig({ allowSharedSchedule: true, allowTemplateWrites: true, timezone: 'UTC' });
  const t = templateFromConfig(cfg);
  assert.equal('allowSharedSchedule' in t, false, '模板不应包含 allowSharedSchedule');
  assert.equal('allowTemplateWrites' in t, false, '模板不应包含 allowTemplateWrites');
  const round = sanitizeTemplateState({ allowSharedSchedule: true, allowTemplateWrites: true, timezone: 'UTC' });
  assert.equal('allowSharedSchedule' in round, false, '恶意模板携带的 allowSharedSchedule 也应被剥离');
  assert.equal('allowTemplateWrites' in round, false, '恶意模板携带的 allowTemplateWrites 也应被剥离');
});

test('voiceOutput 不进模板持久化（agent 级开关，仅 scope=agent 可改）', () => {
  const cfg = resolveConfig({ voiceOutput: true, timezone: 'UTC' });
  const t = templateFromConfig(cfg);
  assert.equal('voiceOutput' in t, false, '模板不应包含 voiceOutput');
  const round = sanitizeTemplateState({ voiceOutput: true, timezone: 'UTC' });
  assert.equal('voiceOutput' in round, false, '恶意模板携带的 voiceOutput 也应被剥离');
});
