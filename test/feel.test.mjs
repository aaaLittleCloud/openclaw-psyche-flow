import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTools } from '../src/tools.ts';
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

const CTX = { agentId: 'main', sessionKey: 'agent:main' };

function feelTool(store, cfg) {
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; }, setSchedule: (items) => { currentCfg = { ...currentCfg, scheduleItems: items }; } },
    CTX,
  );
  return tools.find((t) => t.name === 'psyche_feel');
}

test('psyche_feel: reports growth and sleepinessRate together, persisting both', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const res = await feelTool(store, cfg).execute('c1', {
    growth: { joy: 0.3, surprise: 0.1 },
    sleepinessRate: -5,
  });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.equal(st.emotionGrowth.joy, 0.3);
  assert.equal(st.emotionGrowth.surprise, 0.1);
  assert.equal(st.sleepinessRate, -5);
  assert.equal(st.emotionGrowth.calm, undefined, 'calm has no growth rate');
});

test('psyche_feel: values persist until the agent reports again (no auto overwrite)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.emotionGrowth = { joy: 0.8 };
  s.sleepinessRate = 12;
  await store.set('main', s);
  // Reporting only growth must leave the previously reported sleepinessRate untouched.
  const res = await feelTool(store, cfg).execute('c1', { growth: { anger: 0.4 } });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.deepEqual(st.emotionGrowth, { anger: 0.4 }, 'growth is replaced by the new report');
  assert.equal(st.sleepinessRate, 12, 'unreported rate persists');
});

test('psyche_feel: settles sleepiness under the OLD rate before installing the new one (no retroactive change)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const now = Date.now();
  const HOUR = 3600_000;
  const s = defaultAgentState('main', cfg);
  s.sleepiness = 42;
  s.sleepinessAt = now - HOUR; // 1 hour ago
  s.sleepinessRate = 0; // old rate held during the gap
  await store.set('main', s);
  const res = await feelTool(store, cfg).execute('c1', { growth: {}, sleepinessRate: -20 });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.ok(Math.abs(st.sleepiness - 42) <= 0.01, 'old rate 0 held during the gap — sleepiness unchanged');
  assert.equal(st.sleepinessRate, -20, 'new rate installed for the next interval');
  assert.ok(st.sleepinessAt >= now, 'sleepiness clock advanced to now');
});

test('psyche_feel: clamps out-of-range values and rejects empty calls', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const empty = await feelTool(store, cfg).execute('c1', {});
  assert.equal(empty.details.ok, false, 'empty report is rejected');
  const res = await feelTool(store, cfg).execute('c2', { growth: { joy: 5, sadness: -3 }, sleepinessRate: 999 });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.equal(st.emotionGrowth.joy, 1, 'growth clamped to 1');
  assert.equal(st.emotionGrowth.sadness, 0, 'growth clamped to 0');
  assert.equal(st.sleepinessRate, 20, 'rate clamped to +20');
});

test('psyche_feel: records a self-report entry in moodHistory (bounded to 10)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const feel = feelTool(store, cfg);
  for (let i = 0; i < 12; i += 1) await feel.execute('c' + i, { sleepinessRate: i });
  const st = mem.get('agent:main');
  assert.equal(st.moodHistory.length, 10, 'history bounded to 10');
  assert.match(st.moodHistory[0].reason, /Self-reported/);
});

test('psyche_feel: updatedAt stays monotonic on a clock rollback', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const future = Date.now() + 3600_000;
  const s = defaultAgentState('main', cfg);
  s.updatedAt = future;
  await store.set('main', s);
  await feelTool(store, cfg).execute('c1', { growth: { joy: 0.2 } });
  assert.equal(mem.get('agent:main').updatedAt, future, 'updatedAt should not roll back');
});
