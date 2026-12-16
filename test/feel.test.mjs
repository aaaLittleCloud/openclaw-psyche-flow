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

test('psyche_feel: instant deltas apply immediately (damped) and persist', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const res = await feelTool(store, cfg).execute('c1', {
    deltas: { joy: 0.3, surprise: 0.1 },
  });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  // tanh damping: 0.3 → tanh(0.42) ≈ 0.3969; 0.1 → tanh(0.14) ≈ 0.1391; calm absorbs.
  assert.ok(Math.abs(st.emotions.joy - Math.tanh(0.42)) < 1e-12);
  assert.ok(Math.abs(st.emotions.surprise - Math.tanh(0.14)) < 1e-12);
  assert.ok(st.emotions.calm >= 0);
  assert.equal(('emotionGrowth' in st), false);
  assert.equal(('sleepinessRate' in st), false);
});

test('psyche_feel: sleepiness is never modified by the tool', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.sleepiness = 42;
  await store.set('main', s);
  const res = await feelTool(store, cfg).execute('c1', { deltas: { anger: 0.1 } });
  assert.equal(res.details.ok, true);
  assert.equal(mem.get('agent:main').sleepiness, 42, 'sleepiness untouched');
});

test('psyche_feel: at most 3 emotions applied, extra ignored and reported', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const res = await feelTool(store, cfg).execute('c1', {
    deltas: { joy: 0.1, fear: 0.1, anger: 0.1, disgust: 0.1 },
  });
  assert.equal(res.details.ok, true);
  assert.match(res.content[0].text, /ignored/);
  const st = mem.get('agent:main');
  assert.equal(st.emotions.disgust, 0, '4th emotion ignored');
});

test('psyche_feel: clamps deltas to -1..1, rejects empty and calm-only calls', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const feel = feelTool(store, cfg);
  assert.equal((await feel.execute('c0', {})).details.ok, false, 'empty rejected');
  assert.equal((await feel.execute('c0', { deltas: { calm: 0.5 } })).details.ok, false, 'calm-only rejected');
  const res = await feel.execute('c2', { deltas: { joy: 5, sadness: -3 } });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.ok(st.emotions.joy >= 0 && st.emotions.joy <= 1);
  assert.ok(st.emotions.sadness >= 0);
});

test('psyche_feel: records a self-report entry in moodHistory (bounded to 10)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const feel = feelTool(store, cfg);
  for (let i = 0; i < 12; i += 1) await feel.execute('c' + i, { deltas: { joy: 0.05 } });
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
  await feelTool(store, cfg).execute('c1', { deltas: { joy: 0.1 } });
  assert.equal(mem.get('agent:main').updatedAt, future, 'updatedAt should not roll back');
});
