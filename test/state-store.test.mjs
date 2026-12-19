import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentStateStore, agentKeyOf, AGENT_KEY_PREFIX } from '../src/state-store.ts';
import { defaultAgentState } from '../src/state.ts';

function memoryBackend(initial = new Map()) {
  const writes = [];
  return {
    writes,
    data: initial,
    async lookup(key) { return initial.get(key); },
    async register(key, value) { writes.push([key, value]); initial.set(key, value); },
    async registerIfAbsent(key, value) {
      if (initial.has(key)) return false;
      initial.set(key, value);
      return true;
    },
  };
}

test('agentKeyOf uses the agent: prefix', () => {
  assert.equal(agentKeyOf('main'), `${AGENT_KEY_PREFIX}main`);
  assert.equal(agentKeyOf(undefined), `${AGENT_KEY_PREFIX}`);
});

test('get caches state and falls back to defaults on a missing record', async () => {
  const backend = memoryBackend();
  const store = new AgentStateStore(backend);
  const first = await store.get('main');
  assert.equal(first.agentId, 'main');
  assert.equal(first.version, 4);
  await store.get('main');
  assert.equal(backend.writes.length, 0, 'default state is not persisted');
});

test('get uses template defaults supplied by the callback', async () => {
  const backend = memoryBackend();
  const store = new AgentStateStore(backend, () => resolveConfigWithSleepiness(37));
  const s = await store.get('main');
  assert.equal(s.core.S, 37);
  assert.equal(s.version, 4);
});

function resolveConfigWithSleepiness(v) {
  return {
    allSessions: false, voiceOutput: false, stickersOutput: false, whitelist: [],
    timezone: 'UTC', injectionMode: 'standard', refreshMinutes: 5,
    dynamics: {}, sleepinessCfg: {}, irritationCfg: {}, initialSleepiness: v,
    scheduleItems: [], randomEventsEnabled: false, randomEvents: [],
  };
}

test('set coalesces writes: only the newest pending value is persisted', async () => {
  const backend = memoryBackend();
  let release;
  const gate = new Promise((r) => { release = r; });
  backend.register = async (key, value) => { await gate; backend.writes.push([key, value]); backend.data.set(key, value); };
  const store = new AgentStateStore(backend);
  const a = defaultAgentState('main');
  const b = defaultAgentState('main');
  b.core.S = 88;
  await store.set('main', a);
  await store.set('main', b);
  release();
  await store.flush('main', 500);
  assert.ok(backend.writes.length >= 1);
  assert.equal(backend.writes.at(-1)[1].core.S, 88);
});

test('claimRun is idempotent and persists across store instances', async () => {
  const backend = memoryBackend();
  const first = new AgentStateStore(backend);
  assert.equal(await first.claimRun('main', 'run-1'), true);
  assert.equal(await first.claimRun('main', 'run-1'), false);
  assert.equal(await first.claimRun('main', 'run-2'), true);
  await first.flush('main', 500);
  const second = new AgentStateStore(backend);
  assert.equal(await second.claimRun('main', 'run-1'), false, 'dedup survives restart');
  assert.equal(await second.claimRun('main', 'run-3'), true);
});

test('claimRun with no runId always processes', async () => {
  const store = new AgentStateStore(memoryBackend());
  assert.equal(await store.claimRun('main', ''), true);
  assert.equal(await store.claimRun('main', undefined), true);
});

test('commit waits for the persist to settle', async () => {
  const backend = memoryBackend();
  let resolveWrite;
  backend.register = (key, value) => new Promise((r) => {
    backend.writes.push([key, value]);
    backend.data.set(key, value);
    resolveWrite = r;
  });
  const store = new AgentStateStore(backend);
  const next = defaultAgentState('main');
  next.core.S = 42;
  let committed = false;
  const pending = store.commit('main', next).then(() => { committed = true; });
  await Promise.resolve();
  assert.equal(committed, false);
  resolveWrite();
  await pending;
  assert.equal(committed, true);
  assert.equal(backend.data.get('agent:main').core.S, 42);
});

test('mutate serializes concurrent read-modify-write operations', async () => {
  const backend = memoryBackend();
  const store = new AgentStateStore(backend);
  await Promise.all([
    store.mutate('main', (s) => { s.core.S += 1; }),
    store.mutate('main', (s) => { s.core.S += 1; }),
    store.mutate('main', (s) => { s.core.S += 1; }),
  ]);
  await store.flush('main', 500);
  assert.equal((await store.get('main')).core.S, 3);
});
