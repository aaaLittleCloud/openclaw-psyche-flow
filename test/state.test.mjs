import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultAgentState, sanitizeAgentState, resolveAgentState } from '../src/state.ts';
import { resolveConfig } from '../src/config.ts';

const CONFIG_FIELDS = [
  'sleepinessCfg', 'timezone', 'budgetChars', 'refreshMinutes', 'emotionUpdate',
  'emotionCategories', 'scheduleTypes', 'randomEvents', 'randomEventsEnabled', 'voiceOutput',
];

test('defaultAgentState：配置覆盖字段一律 unset（不落盘）', () => {
  const s = defaultAgentState('s1', resolveConfig({}));
  for (const k of CONFIG_FIELDS) {
    assert.equal(s[k], undefined, `${k} 应 unset`);
  }
  // 运行时字段仍存在
  assert.equal(s.agentId, 's1');
  assert.equal(typeof s.emotions.calm, 'number');
  assert.equal(Array.isArray(s.scheduleItems), true);
});

test('sanitizeAgentState：未显式覆盖时不补写配置字段（保持 unset）', () => {
  const s = defaultAgentState('s1');
  const cleaned = sanitizeAgentState(s);
  for (const k of CONFIG_FIELDS) assert.equal(cleaned[k], undefined, `${k} 应保持 unset`);
});

test('sanitizeAgentState：显式覆盖保留并清洗；非法标量回 unset', () => {
  const raw = {
    ...defaultAgentState('s1'),
    timezone: 'UTC',
    budgetChars: 3000,
    voiceOutput: true,
    randomEventsEnabled: false,
    // 非法标量：应回 unset
    refreshMinutes: 'garbage',
  };
  const cleaned = sanitizeAgentState(raw);
  assert.equal(cleaned.timezone, 'UTC');
  assert.equal(cleaned.budgetChars, 3000);
  assert.equal(cleaned.voiceOutput, true);
  assert.equal(cleaned.randomEventsEnabled, false);
  assert.equal(cleaned.refreshMinutes, undefined, '非法 refreshMinutes 应回 unset');
  // 未提供的仍 unset
  assert.equal(cleaned.sleepinessCfg, undefined);
  assert.equal(cleaned.scheduleTypes, undefined);
});

test('sanitizeAgentState：对象型覆盖存在时清洗（子字段回退默认）', () => {
  const raw = { ...defaultAgentState('s1'), sleepinessCfg: { drainPerReplyChar: 0.05 } };
  const cleaned = sanitizeAgentState(raw);
  assert.equal(cleaned.sleepinessCfg.drainPerReplyChar, 0.05);
  assert.equal(cleaned.sleepinessCfg.idlePerHour, 2, '缺失子字段回退默认');
});

test('resolveAgentState：unset 字段回退全局，显式覆盖优先', () => {
  const cfg = resolveConfig({ timezone: 'UTC', budgetChars: 2000, voiceOutput: true });
  const s = defaultAgentState('s1', cfg);
  const r = resolveAgentState(s, cfg);
  assert.equal(r.timezone, 'UTC');
  assert.equal(r.budgetChars, 2000);
  assert.equal(r.voiceOutput, true);
  assert.equal(r.sleepinessCfg.idlePerHour, 2);

  // 显式覆盖优先于全局
  s.timezone = 'Asia/Shanghai';
  s.voiceOutput = false;
  const r2 = resolveAgentState(s, cfg);
  assert.equal(r2.timezone, 'Asia/Shanghai');
  assert.equal(r2.voiceOutput, false);
  assert.equal(r2.budgetChars, 2000, '未覆盖字段仍回退全局');
});

test('resolveAgentState：不修改入参 state（浅拷贝）', () => {
  const cfg = resolveConfig({});
  const s = defaultAgentState('s1', cfg);
  const r = resolveAgentState(s, cfg);
  assert.notEqual(r, s);
  assert.equal(s.timezone, undefined, '入参 state 的 unset 字段不被写回');
  assert.equal(r.timezone, cfg.timezone, '未配置 timezone 时回退系统时区');
});

test('resolveConfig：未配置 timezone 时默认系统时区，显式配置优先', () => {
  const sys = Intl.DateTimeFormat().resolvedOptions().timeZone;
  assert.equal(resolveConfig({}).timezone, sys);
  assert.equal(resolveConfig({ timezone: 'Asia/Shanghai' }).timezone, 'Asia/Shanghai');
  assert.equal(resolveConfig({ timezone: 'not-a-zone' }).timezone, sys, '非法时区回退系统时区');
});

test('sanitizeAgentState 往返：写入 unset 状态后读出仍 unset', () => {
  const s = defaultAgentState('s1');
  const persisted = JSON.parse(JSON.stringify(sanitizeAgentState(s)));
  assert.equal(persisted.timezone, undefined);
  const reloaded = sanitizeAgentState(persisted);
  for (const k of CONFIG_FIELDS) assert.equal(reloaded[k], undefined, `${k} 应保持 unset`);
});

test('sanitizeAgentState：pendingExchange 清洗（升序、丢弃空白、text 截断 2000）', () => {
  const now = Date.now();
  const raw = {
    ...defaultAgentState('s1'),
    pendingExchange: [
      { at: now + 2000, text: '后' },
      { at: now, text: '  ' },
      { at: now + 1000, text: '中'.repeat(3000) },
      { at: now + 500, text: '前' },
    ],
  };
  const cleaned = sanitizeAgentState(raw);
  assert.equal(cleaned.pendingExchange.length, 3, '空白项应丢弃');
  assert.equal(cleaned.pendingExchange[0].text, '前');
  assert.equal(cleaned.pendingExchange[1].text, '中'.repeat(2000), 'text 应截断到 2000');
  assert.equal(cleaned.pendingExchange[2].text, '后');
});

test('sanitizeAgentState：pendingExchange 截断至 50 条', () => {
  const now = Date.now();
  const raw = { ...defaultAgentState('s1'), pendingExchange: Array.from({ length: 60 }, (_, i) => ({ at: now + i, text: `t${i}` })) };
  const cleaned = sanitizeAgentState(raw);
  assert.equal(cleaned.pendingExchange.length, 50);
  assert.equal(cleaned.pendingExchange[49].text, 't49', '升序后保留最早的 50 条');
});

test('resolveAgentState：emotionUpdate 回退全局时包含 minTurns', () => {
  const cfg = resolveConfig({ emotions: { minTurns: 5 } });
  const s = defaultAgentState('s1', cfg);
  const r = resolveAgentState(s, cfg);
  assert.equal(r.emotionUpdate.minTurns, 5);
  assert.equal(s.emotionUpdate, undefined, '未显式覆盖时仍 unset');
});
