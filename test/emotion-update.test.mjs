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

/** Strict JSON of the 7 non-calm growth rates + confidence (English id keys, full parse/write-back path). */
const EMOTION_JSON = (confidence, growth) => JSON.stringify({
  growth: growth ?? { joy: 0.3, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0.1, contempt: 0 },
  confidence,
});

test('scheduleEmotionUpdate: fires early once accumulated turns reach minTurns (no need to wait out debounce)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 2, debounceMinutes: 1440, minConfidence: 0 } });
  const { store, mem } = makeStore(cfg);
  const now = Date.now();
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [{ at: now, text: 'a' }, { at: now, text: 'b' }];
  s.lastMoodUpdate = { at: now, reason: '' }; // debounce not yet passed
  await store.set('main', s);

  let called = null;
  await scheduleEmotionUpdate(store, () => cfg, async (params) => {
    called = params;
    return { text: EMOTION_JSON(100) };
  }, 'main');

  assert.ok(called, 'should trigger inference when minTurns reached');
  assert.match(called.message, /^\[Data boundary\]/, 'inference message should carry the data-boundary prefix');
  assert.ok(called.message.endsWith('a\nb'));
  assert.deepEqual(mem.get('agent:main').pendingExchange, [], 'buffer should be cleared after firing');
});

test('scheduleEmotionUpdate: fires when debounce passed even without reaching minTurns', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 3, debounceMinutes: 0.05, minConfidence: 0 } });
  const { store } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [{ at: Date.now(), text: 'hello' }];
  s.lastMoodUpdate = { at: 0, reason: '' }; // never updated → debounce treated as passed
  await store.set('main', s);

  let called = null;
  await scheduleEmotionUpdate(store, () => cfg, async (params) => {
    called = params;
    return { text: EMOTION_JSON(100) };
  }, 'main');

  assert.ok(called, 'debounce passed should trigger');
  assert.match(called.message, /^\[Data boundary\]/);
  assert.ok(called.message.endsWith('hello'));
});

test('scheduleEmotionUpdate: does not fire when debounce not passed and minTurns not reached', async () => {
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

  assert.equal(called, false, 'condition not met should not fire');
  assert.equal(mem.get('agent:main').pendingExchange.length, 2, 'buffer should be kept');
});

test('scheduleEmotionUpdate: takes only the dialogue within the 2-minute window', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 1, debounceMinutes: 2, minConfidence: 0 } });
  const { store } = makeStore(cfg);
  const now = Date.now();
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [
    { at: now - 200000, text: 'old dialogue' },
    { at: now, text: 'new one' },
    { at: now, text: 'new two' },
  ];
  s.lastMoodUpdate = { at: 0, reason: '' };
  await store.set('main', s);

  let message = null;
  await scheduleEmotionUpdate(store, () => cfg, async (params) => {
    message = params.message;
    return { text: EMOTION_JSON(100) };
  }, 'main');

  assert.match(message, /^\[Data boundary\]/);
  assert.ok(message.endsWith('new one\nnew two'), 'old dialogue outside the window should be excluded');
});

test('scheduleEmotionUpdate: restores buffer and debounce anchor on inference failure (no data loss, no debounce reset)', async () => {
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
  assert.equal(after.pendingExchange.length, 2, 'buffer should be restored after failure');
  assert.deepEqual(after.pendingExchange.map((e) => e.text), ['a', 'b']);
  assert.equal(after.lastMoodUpdate.at, now - 1000, 'debounce anchor should be restored after failure');
  assert.equal(after.lastMoodUpdate.reason, 'prev');
});

test('scheduleEmotionUpdate: non-JSON output restores buffer and debounce anchor', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 2, debounceMinutes: 1440, minConfidence: 0 } });
  const { store, mem } = makeStore(cfg);
  const now = Date.now();
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [{ at: now, text: 'x' }, { at: now, text: 'y' }];
  s.lastMoodUpdate = { at: now - 1000, reason: '' };
  await store.set('main', s);

  await scheduleEmotionUpdate(store, () => cfg, async () => ({ text: 'this is not JSON' }), 'main');

  const after = mem.get('agent:main');
  assert.equal(after.pendingExchange.length, 2, 'buffer should be restored after non-JSON');
  assert.equal(after.lastMoodUpdate.at, now - 1000, 'debounce anchor should be restored after non-JSON');
});

test('scheduleEmotionUpdate: low confidence restores buffer and debounce anchor', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 2, debounceMinutes: 1440, minConfidence: 50 } });
  const { store, mem } = makeStore(cfg);
  const now = Date.now();
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [{ at: now, text: 'x' }, { at: now, text: 'y' }];
  s.lastMoodUpdate = { at: now - 1000, reason: '' };
  await store.set('main', s);

  await scheduleEmotionUpdate(store, () => cfg, async () => ({ text: EMOTION_JSON(10) }), 'main');

  const after = mem.get('agent:main');
  assert.equal(after.pendingExchange.length, 2, 'buffer should be restored after low confidence');
  assert.equal(after.lastMoodUpdate.at, now - 1000, 'debounce anchor should be restored after low confidence');
});

test('scheduleEmotionUpdate: on success clears only in-window entries, keeps out-of-window old dialogue (no data loss)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 1, debounceMinutes: 2, minConfidence: 0 } });
  const { store, mem } = makeStore(cfg);
  const now = Date.now();
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [
    { at: now - 200000, text: 'old dialogue' },
    { at: now, text: 'new one' },
    { at: now, text: 'new two' },
  ];
  s.lastMoodUpdate = { at: 0, reason: '' };
  await store.set('main', s);

  await scheduleEmotionUpdate(store, () => cfg, async () => ({ text: EMOTION_JSON(100) }), 'main');

  const after = mem.get('agent:main');
  assert.deepEqual(after.pendingExchange.map((e) => e.text), ['old dialogue'], 'out-of-window old dialogue should stay in the buffer');
});

test('scheduleEmotionUpdate: writes an informative reason on success (readable for troubleshooting)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 1, debounceMinutes: 2, minConfidence: 0 } });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [{ at: Date.now(), text: 'hello' }];
  s.lastMoodUpdate = { at: 0, reason: '' };
  await store.set('main', s);

  await scheduleEmotionUpdate(store, () => cfg, async () => ({ text: EMOTION_JSON(80) }), 'main');

  const after = mem.get('agent:main');
  assert.ok(after.lastMoodUpdate.reason.length > 0, 'lastMoodUpdate.reason should not be empty');
  assert.match(after.lastMoodUpdate.reason, /confidence 80%/);
  assert.equal(after.moodHistory.length, 1);
  assert.match(after.moodHistory[0].reason, /confidence 80%/);
  // writes back the model-defined growth params (7 non-calm growth rates; sleepiness is not model-owned)
  assert.deepEqual(after.emotionGrowth, { joy: 0.3, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0.1, contempt: 0 });
});

test('scheduleEmotionUpdate: failure recovery sorts by time, keeps the latest 50 (P0-1)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 1, debounceMinutes: 2, minConfidence: 0 } });
  const { store, mem } = makeStore(cfg);
  const now = Date.now();
  const s = defaultAgentState('main', cfg);
  const oldEntries = Array.from({ length: 20 }, (_, i) => ({ at: now - 200000 + i, text: `old${i}` }));
  const drainedEntries = Array.from({ length: 30 }, (_, i) => ({ at: now + i, text: `new${i}` }));
  s.pendingExchange = [...oldEntries, ...drainedEntries];
  s.lastMoodUpdate = { at: 0, reason: '' };
  await store.set('main', s);

  // 20 more updates arrive during inference, then the inference fails
  const extraEntries = Array.from({ length: 20 }, (_, i) => ({ at: now + 1000 + i, text: `extra${i}` }));
  await scheduleEmotionUpdate(store, () => cfg, async () => {
    const cur = await store.get('main');
    cur.pendingExchange = [...cur.pendingExchange, ...extraEntries];
    await store.set('main', cur);
    throw new Error('boom');
  }, 'main');

  const after = mem.get('agent:main');
  assert.equal(after.pendingExchange.length, 50, 'keep the latest 50 after failure');
  const texts = after.pendingExchange.map((e) => e.text);
  for (const e of drainedEntries) assert.ok(texts.includes(e.text), `drained entry ${e.text} should be kept (not sliced away)`);
  for (const e of extraEntries) assert.ok(texts.includes(e.text), `new entry ${e.text} should be kept`);
});

test('scheduleEmotionUpdate: failure recovery does not overwrite a success already persisted (P1-5)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 1, debounceMinutes: 2, minConfidence: 0 } });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [{ at: Date.now(), text: 'a' }];
  s.lastMoodUpdate = { at: 0, reason: '' };
  await store.set('main', s);

  await scheduleEmotionUpdate(store, () => cfg, async () => {
    // simulate a concurrent successful party having written the real result, then this inference fails
    const cur = await store.get('main');
    cur.lastMoodUpdate = { at: Date.now(), reason: 'Auto emotion update (confidence 100%)' };
    await store.set('main', cur);
    throw new Error('boom');
  }, 'main');

  const after = mem.get('agent:main');
  assert.match(after.lastMoodUpdate.reason, /confidence 100/, "the successful party's lastMoodUpdate should not be rolled back by the failure");
});

test('scheduleEmotionUpdate: clock monotonic (updatedAt does not go backwards)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 1, debounceMinutes: 2, minConfidence: 0 } });
  const { store, mem } = makeStore(cfg);
  const future = Date.now() + 3600e3;
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [{ at: Date.now(), text: 'a' }];
  s.updatedAt = future;
  s.lastMoodUpdate = { at: 0, reason: '' };
  await store.set('main', s);

  await scheduleEmotionUpdate(store, () => cfg, async () => ({ text: EMOTION_JSON(100) }), 'main');

  const after = mem.get('agent:main');
  assert.equal(after.updatedAt, future, 'updatedAt should stay monotonic, not roll back to the current time');
});

test('scheduleEmotionUpdate: on failure with a reset during inference (epoch change), does not push the old dialogue back (P2)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 1, debounceMinutes: 2, minConfidence: 0 } });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [{ at: Date.now(), text: 'old dialogue' }];
  s.lastMoodUpdate = { at: 0, reason: '' };
  s.resetEpoch = 3;
  await store.set('main', s);

  await scheduleEmotionUpdate(store, () => cfg, async () => {
    // simulate the user running psyche_state_reset scope=emotions during inference: epoch+1 and buffer/anchor cleared
    const cur = await store.get('main');
    cur.resetEpoch = (cur.resetEpoch ?? 0) + 1;
    cur.pendingExchange = [];
    cur.lastMoodUpdate = { at: 0, reason: '' };
    await store.set('main', cur);
    throw new Error('boom');
  }, 'main');

  const after = mem.get('agent:main');
  assert.equal(after.pendingExchange.length, 0, 'after reset, failure recovery should not push back the already-drained old dialogue');
});

test('scheduleEmotionUpdate: on success with a reset during inference, does not overwrite the reset emotions (P2)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 1, debounceMinutes: 2, minConfidence: 0 } });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [{ at: Date.now(), text: 'a' }];
  s.lastMoodUpdate = { at: 0, reason: '' };
  s.resetEpoch = 1;
  await store.set('main', s);

  await scheduleEmotionUpdate(store, () => cfg, async () => {
    // simulate a reset during inference: epoch+1 and emotions set back to fully calm
    const cur = await store.get('main');
    cur.resetEpoch = (cur.resetEpoch ?? 0) + 1;
    cur.emotions = defaultAgentState('main', cfg).emotions;
    cur.pendingExchange = [];
    cur.lastMoodUpdate = { at: 0, reason: '' };
    await store.set('main', cur);
    return { text: EMOTION_JSON(100) };
  }, 'main');

  const after = mem.get('agent:main');
  assert.equal(after.lastMoodUpdate.reason, '', 'after reset, should not write the inference lastMoodUpdate');
  assert.deepEqual(after.pendingExchange, [], 'buffer should stay empty after reset');
});

test('scheduleEmotionUpdate: Phase 2 settles sleepiness under the OLD rate, then installs the model rate', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 1, debounceMinutes: 2, minConfidence: 0 } });
  const { store, mem } = makeStore(cfg);
  const now = Date.now();
  const HOUR = 3600_000;
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [{ at: now, text: 'hello' }];
  s.lastMoodUpdate = { at: 0, reason: '' };
  s.sleepiness = 42;
  s.sleepinessAt = now - HOUR; // 1 hour ago
  s.sleepinessRate = 0; // old rate: no drift during the gap
  await store.set('main', s);

  await scheduleEmotionUpdate(store, () => cfg, async () => ({
    text: JSON.stringify({ growth: { joy: 0.2, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 }, sleepinessRate: -5, confidence: 100 }),
  }), 'main');

  const after = mem.get('agent:main');
  assert.equal(after.sleepiness, 42, 'old rate 0 held during the gap — sleepiness unchanged');
  assert.equal(after.sleepinessRate, -5, 'new model rate installed for the next interval');
  assert.equal(after.emotionGrowth.joy, 0.2, 'growth rates still written');
  assert.ok(after.sleepinessAt >= now, 'sleepiness clock advanced to now');
});

test('scheduleEmotionUpdate: model may omit sleepinessRate → holds steady (0), invalid clamps', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { minTurns: 1, debounceMinutes: 2, minConfidence: 0 } });
  const { store, mem } = makeStore(cfg);
  const now = Date.now();
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [{ at: now, text: 'hello' }];
  await store.set('main', s);

  await scheduleEmotionUpdate(store, () => cfg, async () => ({
    text: JSON.stringify({ growth: {}, confidence: 100 }), // no sleepinessRate key
  }), 'main');
  assert.equal(mem.get('agent:main').sleepinessRate, 0, 'missing rate → hold steady');
});
