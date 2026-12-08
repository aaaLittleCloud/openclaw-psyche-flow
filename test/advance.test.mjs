import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyActivityEmotionDrift, advanceSessionState } from '../src/advance.ts';
import { resolveConfig } from '../src/config.ts';
import { defaultSessionState, resolveSessionState } from '../src/state.ts';
import { normalizeEmotions } from '../src/emotions.ts';

const TZ = 'Asia/Shanghai';
const TUE_1803 = Date.UTC(2026, 11, 1, 10, 3, 28); // 2026-12-01 18:03 CST，周二
const cfg = resolveConfig({ timezone: TZ });

// 进行中的工作活动（工作日 17:00–19:00）
const WORK_ITEM = [{ id: 'w1', title: '工作', weekday: 2, start: '17:00', end: '19:00', type: 'work', note: '' }];

function baseState() {
  const s = defaultSessionState('adv');
  s.updatedAt = TUE_1803 - 3600e3; // 1 小时前
  s.sleepinessAt = TUE_1803 - 3600e3;
  s.emotions = normalizeEmotions({ joy: 0, sadness: 0, anger: 0, calm: 1, fear: 0, disgust: 0, surprise: 0, contempt: 0 });
  return s;
}

test('applyActivityEmotionDrift：进行中工作活动让情绪向 bias 漂移（calm 降、anger/fear 升）', () => {
  const s = baseState();
  const out = applyActivityEmotionDrift(s, TUE_1803, s.updatedAt, WORK_ITEM, cfg.scheduleTypes, TZ);
  assert.ok(out.emotions.calm < s.emotions.calm, 'calm 应下降');
  assert.ok(out.emotions.anger > s.emotions.anger, 'anger 应上升');
  assert.ok(out.emotions.fear > s.emotions.fear, 'fear 应上升');
  // 归一化仍和恒 1
  const sum = Object.values(out.emotions).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-6, '漂移后仍归一化');
});

test('applyActivityEmotionDrift：无进行中活动时不改变情绪', () => {
  const s = baseState();
  const out = applyActivityEmotionDrift(s, TUE_1803, s.updatedAt, [], cfg.scheduleTypes, TZ);
  assert.deepEqual(out.emotions, s.emotions);
});

test('applyActivityEmotionDrift：elapsedHours≤0 不漂移', () => {
  const s = baseState();
  const out = applyActivityEmotionDrift(s, TUE_1803, TUE_1803 + 1000, WORK_ITEM, cfg.scheduleTypes, TZ);
  assert.deepEqual(out.emotions, s.emotions);
});

test('applyActivityEmotionDrift：无 bias 的活动类型（normal）不漂移', () => {
  const s = baseState();
  const normal = [{ id: 'n1', title: '其他', weekday: 2, start: '17:00', end: '19:00', type: 'normal', note: '' }];
  const out = applyActivityEmotionDrift(s, TUE_1803, s.updatedAt, normal, cfg.scheduleTypes, TZ);
  assert.deepEqual(out.emotions, s.emotions);
});

test('advanceSessionState：完整推进 updatedAt/sleepinessAt 前进到 now，且情绪随时间衰减', () => {
  const s = baseState();
  // 初始非平静情绪较大，半衰期 4h 的 joy，经过 1 小时会衰减
  s.emotions = normalizeEmotions({ joy: 0.6, sadness: 0, anger: 0, calm: 0.2, fear: 0, disgust: 0, surprise: 0.1, contempt: 0.1 });
  const out = advanceSessionState(s, cfg, WORK_ITEM, TUE_1803);
  assert.equal(out.updatedAt, TUE_1803);
  assert.equal(out.sleepinessAt, TUE_1803);
  // joy 经过 1 小时指数衰减（半衰期 4h → 乘 2^(-1/4)≈0.84，且因 calm=余量再归一，joy 会再被压缩）
  assert.ok(out.emotions.joy < s.emotions.joy, 'joy 应随时间衰减');
  assert.ok(Math.abs(Object.values(out.emotions).reduce((a, b) => a + b, 0) - 1) < 1e-6);
});

test('advanceSessionState：掷骰使用会话级 randomEvents（非 config 模板）', () => {
  const s = baseState();
  s.randomEvents = [
    { id: 'custom', name: '自定义', text: '自定义事件', cron: '* * * * *', probability: 1, cooldownDays: 0, durationMinutes: 60, sleepinessDelta: 10, emotionDeltas: { joy: 0.3 }, exclusiveGroup: '' },
  ];
  s.randomEventsEnabled = true;
  // 每分钟都触发（probability=1），18:03 会命中
  const out = advanceSessionState(s, cfg, [], TUE_1803);
  assert.equal(out.activeEffects.length, 1, '自定义会话级事件应触发并产生效果');
  assert.equal(out.activeEffects[0].name, '自定义');
});

test('advanceSessionState：randomEventsEnabled=false 时不掷骰', () => {
  const s = baseState();
  s.randomEvents = [
    { id: 'x', name: 'x', text: 'x', cron: '* * * * *', probability: 1, cooldownDays: 0, durationMinutes: 60, sleepinessDelta: 10, emotionDeltas: {}, exclusiveGroup: '' },
  ];
  s.randomEventsEnabled = false;
  const out = advanceSessionState(s, cfg, [], TUE_1803);
  assert.equal(out.activeEffects.length, 0);
});

test('defaultSessionState：会话级 scheduleTypes 默认 unset，resolveSessionState 回退全局七类', () => {
  const s = defaultSessionState('x');
  assert.equal(s.scheduleTypes, undefined, '配置覆盖字段默认不落盘');
  const resolved = resolveSessionState(s, cfg).scheduleTypes;
  assert.equal(resolved.length, 7);
  assert.deepEqual(resolved.map((t) => t.id), ['sleep', 'rest', 'work', 'sport', 'social', 'leisure', 'normal']);
  assert.equal(resolved.find((t) => t.id === 'sleep').sleepinessPerHour, -12);
  assert.equal(resolved.find((t) => t.id === 'rest').sleepinessPerHour, -6);
  assert.equal(resolved.find((t) => t.id === 'work').sleepinessPerHour, 6);
  assert.equal(resolved.find((t) => t.id === 'normal').sleepinessPerHour, 0);
});

test('defaultSessionState：初始困倦 = cfg.initialSleepiness，初始情绪 = baseline 归一化', () => {
  const c = resolveConfig({ initialSleepiness: 30, emotions: { categories: [{ id: 'joy', baseline: 0.5 }] } });
  const s = defaultSessionState('x', c);
  assert.equal(s.sleepiness, 30);
  assert.ok(s.emotions.joy > 0.3, '初始情绪应反映自定义 baseline');
  assert.ok(Math.abs(Object.values(s.emotions).reduce((a, b) => a + b, 0) - 1) < 1e-9);
});

test('advanceSessionState：使用会话级 scheduleTypes 速率（非 config 模板）', () => {
  const s = baseState();
  // 会话级把 work 速率改为 0（config 模板仍是 +6/小时）
  s.scheduleTypes = resolveSessionState(s, cfg).scheduleTypes.map((t) => (t.id === 'work' ? { ...t, sleepinessPerHour: 0 } : t));
  s.sleepiness = 10;
  const out = advanceSessionState(s, cfg, WORK_ITEM, TUE_1803);
  // work 进行中 1 小时，会话级速率 0 → 困倦保持 10（若误用 config 模板 +6 会变成 16）
  assert.equal(out.sleepiness, 10);
});
