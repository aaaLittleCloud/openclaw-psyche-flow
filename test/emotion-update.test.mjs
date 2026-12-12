import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scheduleEmotionUpdate } from '../src/emotion-update.ts';
import { AgentStateStore } from '../src/state-store.ts';
import { resolveConfig } from '../src/config.ts';
import { defaultAgentState } from '../src/state.ts';

function makeStore(cfg) {
  const mem = new Map();
  const backend = {
    lookup: async (key) => mem.get(key),
    register: async (key, value) => { mem.set(key, value); },
    registerIfAbsent: async (key, value) => { if (mem.has(key)) return false; mem.set(key, value); return true; },
  };
  const store = new AgentStateStore(backend, () => cfg);
  return { store, mem };
}

/** 8 类完整分布 + confidence 的严格 JSON（英文 id 键，走完解析/混合/写回全链路）。 */
const EMOTION_JSON = (confidence) => JSON.stringify({
  emotions: { joy: 10, sadness: 0, anger: 0, calm: 80, fear: 0, disgust: 0, surprise: 10, contempt: 0 },
  confidence,
});

test('scheduleEmotionUpdate：累积轮数达到 minTurns 时提前触发（不必等 debounce）', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 2, debounceMinutes: 1440, minConfidence: 0 } });
  const { store, mem } = makeStore(cfg);
  const now = Date.now();
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [{ at: now, text: 'a' }, { at: now, text: 'b' }];
  s.lastMoodUpdate = { at: now, reason: '' }; // debounce 尚未过
  await store.set('main', s);

  let called = null;
  await scheduleEmotionUpdate(store, () => cfg, async (params) => {
    called = params;
    return { text: EMOTION_JSON(100) };
  }, 'main');

  assert.ok(called, '达到 minTurns 应触发推理');
  assert.equal(called.message, 'a\nb');
  assert.deepEqual(mem.get('agent:main').pendingExchange, [], '触发后应清空缓冲');
});

test('scheduleEmotionUpdate：debounce 已过时即使未达 minTurns 也触发', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 3, debounceMinutes: 0.05, minConfidence: 0 } });
  const { store } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [{ at: Date.now(), text: 'hello' }];
  s.lastMoodUpdate = { at: 0, reason: '' }; // 从未更新过 → debounce 视为已过
  await store.set('main', s);

  let called = null;
  await scheduleEmotionUpdate(store, () => cfg, async (params) => {
    called = params;
    return { text: EMOTION_JSON(100) };
  }, 'main');

  assert.ok(called, 'debounce 已过应触发');
  assert.equal(called.message, 'hello');
});

test('scheduleEmotionUpdate：debounce 未过且未达 minTurns 时不触发', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 3, debounceMinutes: 1440, minConfidence: 0 } });
  const { store, mem } = makeStore(cfg);
  const now = Date.now();
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [{ at: now, text: 'a' }, { at: now, text: 'b' }];
  s.lastMoodUpdate = { at: now, reason: '' };
  await store.set('main', s);

  let called = false;
  await scheduleEmotionUpdate(store, () => cfg, async () => {
    called = true;
    return { text: EMOTION_JSON(100) };
  }, 'main');

  assert.equal(called, false, '条件未满足不应触发');
  assert.equal(mem.get('agent:main').pendingExchange.length, 2, '缓冲应保留');
});

test('scheduleEmotionUpdate：仅取 2 分钟窗口内的对话', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 1, debounceMinutes: 2, minConfidence: 0 } });
  const { store } = makeStore(cfg);
  const now = Date.now();
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [
    { at: now - 200000, text: '旧对话' },
    { at: now, text: '新一' },
    { at: now, text: '新二' },
  ];
  s.lastMoodUpdate = { at: 0, reason: '' };
  await store.set('main', s);

  let message = null;
  await scheduleEmotionUpdate(store, () => cfg, async (params) => {
    message = params.message;
    return { text: EMOTION_JSON(100) };
  }, 'main');

  assert.equal(message, '新一\n新二', '窗口外的旧对话应被排除');
});

test('scheduleEmotionUpdate：推理失败时还原缓冲与 debounce 锚点（不丢数据、不重置防抖）', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 2, debounceMinutes: 1440, minConfidence: 0 } });
  const { store, mem } = makeStore(cfg);
  const now = Date.now();
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [{ at: now, text: 'a' }, { at: now, text: 'b' }];
  s.lastMoodUpdate = { at: now - 1000, reason: 'prev' };
  await store.set('main', s);

  await scheduleEmotionUpdate(store, () => cfg, async () => {
    throw new Error('boom');
  }, 'main');

  const after = mem.get('agent:main');
  assert.equal(after.pendingExchange.length, 2, '失败后缓冲应还原');
  assert.deepEqual(after.pendingExchange.map((e) => e.text), ['a', 'b']);
  assert.equal(after.lastMoodUpdate.at, now - 1000, '失败后 debounce 锚点应还原');
  assert.equal(after.lastMoodUpdate.reason, 'prev');
});

test('scheduleEmotionUpdate：非 JSON 输出还原缓冲与 debounce 锚点', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 2, debounceMinutes: 1440, minConfidence: 0 } });
  const { store, mem } = makeStore(cfg);
  const now = Date.now();
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [{ at: now, text: 'x' }, { at: now, text: 'y' }];
  s.lastMoodUpdate = { at: now - 1000, reason: '' };
  await store.set('main', s);

  await scheduleEmotionUpdate(store, () => cfg, async () => ({ text: '这不是 JSON' }), 'main');

  const after = mem.get('agent:main');
  assert.equal(after.pendingExchange.length, 2, '非 JSON 后缓冲应还原');
  assert.equal(after.lastMoodUpdate.at, now - 1000, '非 JSON 后 debounce 锚点应还原');
});

test('scheduleEmotionUpdate：低置信度还原缓冲与 debounce 锚点', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 2, debounceMinutes: 1440, minConfidence: 50 } });
  const { store, mem } = makeStore(cfg);
  const now = Date.now();
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [{ at: now, text: 'x' }, { at: now, text: 'y' }];
  s.lastMoodUpdate = { at: now - 1000, reason: '' };
  await store.set('main', s);

  await scheduleEmotionUpdate(store, () => cfg, async () => ({ text: EMOTION_JSON(10) }), 'main');

  const after = mem.get('agent:main');
  assert.equal(after.pendingExchange.length, 2, '低置信度后缓冲应还原');
  assert.equal(after.lastMoodUpdate.at, now - 1000, '低置信度后 debounce 锚点应还原');
});
