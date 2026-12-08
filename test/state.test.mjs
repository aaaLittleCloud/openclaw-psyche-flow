import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultSessionState, sanitizeSessionState, resolveSessionState } from '../src/state.ts';
import { resolveConfig } from '../src/config.ts';

const CONFIG_FIELDS = [
  'sleepinessCfg', 'timezone', 'budgetChars', 'refreshMinutes', 'emotionUpdate',
  'emotionCategories', 'scheduleTypes', 'randomEvents', 'randomEventsEnabled', 'voiceOutput',
];

test('defaultSessionState：配置覆盖字段一律 unset（不落盘）', () => {
  const s = defaultSessionState('s1', resolveConfig({}));
  for (const k of CONFIG_FIELDS) {
    assert.equal(s[k], undefined, `${k} 应 unset`);
  }
  // 运行时字段仍存在
  assert.equal(s.sessionId, 's1');
  assert.equal(typeof s.emotions.calm, 'number');
  assert.equal(Array.isArray(s.scheduleItems), true);
  assert.equal(s.injectionEnabled, true);
});

test('sanitizeSessionState：未显式覆盖时不补写配置字段（保持 unset）', () => {
  const s = defaultSessionState('s1');
  const cleaned = sanitizeSessionState(s);
  for (const k of CONFIG_FIELDS) assert.equal(cleaned[k], undefined, `${k} 应保持 unset`);
});

test('sanitizeSessionState：显式覆盖保留并清洗；非法标量回 unset', () => {
  const raw = {
    ...defaultSessionState('s1'),
    timezone: 'UTC',
    budgetChars: 3000,
    voiceOutput: true,
    randomEventsEnabled: false,
    // 非法标量：应回 unset
    refreshMinutes: 'garbage',
  };
  const cleaned = sanitizeSessionState(raw);
  assert.equal(cleaned.timezone, 'UTC');
  assert.equal(cleaned.budgetChars, 3000);
  assert.equal(cleaned.voiceOutput, true);
  assert.equal(cleaned.randomEventsEnabled, false);
  assert.equal(cleaned.refreshMinutes, undefined, '非法 refreshMinutes 应回 unset');
  // 未提供的仍 unset
  assert.equal(cleaned.sleepinessCfg, undefined);
  assert.equal(cleaned.scheduleTypes, undefined);
});

test('sanitizeSessionState：对象型覆盖存在时清洗（子字段回退默认）', () => {
  const raw = { ...defaultSessionState('s1'), sleepinessCfg: { drainPerReplyChar: 0.05 } };
  const cleaned = sanitizeSessionState(raw);
  assert.equal(cleaned.sleepinessCfg.drainPerReplyChar, 0.05);
  assert.equal(cleaned.sleepinessCfg.idlePerHour, 2, '缺失子字段回退默认');
});

test('resolveSessionState：unset 字段回退全局，显式覆盖优先', () => {
  const cfg = resolveConfig({ timezone: 'UTC', budgetChars: 2000, voiceOutput: true });
  const s = defaultSessionState('s1', cfg);
  const r = resolveSessionState(s, cfg);
  assert.equal(r.timezone, 'UTC');
  assert.equal(r.budgetChars, 2000);
  assert.equal(r.voiceOutput, true);
  assert.equal(r.sleepinessCfg.idlePerHour, 2);

  // 显式覆盖优先于全局
  s.timezone = 'Asia/Shanghai';
  s.voiceOutput = false;
  const r2 = resolveSessionState(s, cfg);
  assert.equal(r2.timezone, 'Asia/Shanghai');
  assert.equal(r2.voiceOutput, false);
  assert.equal(r2.budgetChars, 2000, '未覆盖字段仍回退全局');
});

test('resolveSessionState：不修改入参 state（浅拷贝）', () => {
  const cfg = resolveConfig({});
  const s = defaultSessionState('s1', cfg);
  const r = resolveSessionState(s, cfg);
  assert.notEqual(r, s);
  assert.equal(s.timezone, undefined, '入参 state 的 unset 字段不被写回');
  assert.equal(r.timezone, 'Asia/Shanghai');
});

test('sanitizeSessionState 往返：写入 unset 状态后读出仍 unset', () => {
  const s = defaultSessionState('s1');
  const persisted = JSON.parse(JSON.stringify(sanitizeSessionState(s)));
  assert.equal(persisted.timezone, undefined);
  const reloaded = sanitizeSessionState(persisted);
  for (const k of CONFIG_FIELDS) assert.equal(reloaded[k], undefined, `${k} 应保持 unset`);
});
