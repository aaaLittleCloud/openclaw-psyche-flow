import test from 'node:test';
import assert from 'node:assert/strict';
import { createTools } from '../src/tools.ts';
import { AgentStateStore } from '../src/state-store.ts';
import { resolveConfig } from '../src/config.ts';
import { EMOTION_IDS, logit } from '../src/core/index.ts';
import { defaultAgentState } from '../src/state.ts';

function memoryBackend(initial = new Map()) {
  return {
    data: initial,
    async lookup(key) { return initial.get(key); },
    async register(key, value) { initial.set(key, value); },
    async registerIfAbsent(key, value) {
      if (initial.has(key)) return false;
      initial.set(key, value);
      return true;
    },
  };
}

function fixture(over = {}) {
  const backend = memoryBackend();
  let config = resolveConfig({ whitelist: ['main'], timezone: 'UTC', initialSleepiness: 10, ...over });
  let globalSchedule = [];
  const store = new AgentStateStore(backend);
  const tools = createTools(
    {
      store,
      getConfig: () => config,
      setConfig: (next) => { config = next; },
      setSchedule: (items) => { globalSchedule = items; },
    },
    { agentId: 'main' },
  );
  return {
    tools, store, backend, config: () => config, schedule: () => globalSchedule,
    byName: (name) => tools.find((t) => t.name === name),
  };
}

const run = (tool, params = {}) => tool.execute('call-1', params);

function runTool(f, name, params) {
  return run(f.byName(name), params);
}

test('createTools exposes exactly the nine 4.0 tools with descriptions', () => {
  const f = fixture();
  assert.deepEqual(f.tools.map((t) => t.name), [
    'psyche_schedule_set', 'psyche_schedule_query', 'psyche_event_set', 'psyche_event_query',
    'psyche_config_set', 'psyche_config_query', 'psyche_state_reset', 'psyche_feel',
    'psyche_relation',
  ]);
  for (const t of f.tools) assert.ok(t.description.length > 0, `${t.name} has a description`);
});

test('tools fail closed for a non-whitelisted agent', async () => {
  const backend = memoryBackend();
  const store = new AgentStateStore(backend);
  const tools = createTools(
    {
      store,
      getConfig: () => resolveConfig({ whitelist: ['main'] }),
      setConfig: () => {},
      setSchedule: () => {},
    },
    { agentId: 'bob' },
  );
  for (const tool of tools) {
    const result = await tool.execute('c', tool.name === 'psyche_feel' ? { deltas: { joy: 0.5 } } : {});
    assert.equal(result.details.ok, false, `${tool.name} rejects bob`);
    assert.match(result.content[0].text, /whitelist/i);
  }
});

test('psyche_feel applies mood deltas through the facade and auto-eases the opposite', async () => {
  const f = fixture();
  const before = await f.store.get('main');
  assert.equal(before.version, 4);
  // Snapshot values: the store reuses the cached object, so capture scalars first.
  const joyBefore = before.core.logits.joy;
  const sadnessBefore = before.core.logits.sadness;
  const result = await runTool(f, 'psyche_feel', { deltas: { joy: 1 } });
  assert.equal(result.details.ok, true);
  const after = await f.store.get('main');
  // joy logit lifted, sadness (opposite on wheel) suppressed
  assert.ok(after.core.logits.joy > joyBefore);
  assert.ok(after.core.logits.sadness < sadnessBefore);
});

test('psyche_feel filters unknown ids and empty deltas; caps at 3 applied', async () => {
  const f = fixture();
  assert.equal((await runTool(f, 'psyche_feel', { deltas: { calm: 0.5 } })).details.ok, false);
  assert.equal((await runTool(f, 'psyche_feel', { deltas: { joy: 0 } })).details.ok, false);
  // Four keys are accepted but only the strongest three are applied (core global cap).
  const four = Object.fromEntries(EMOTION_IDS.slice(0, 4).map((id) => [id, 0.5]));
  const r = await runTool(f, 'psyche_feel', { deltas: four });
  assert.equal(r.details.ok, true);
  assert.match(r.content[0].text, /3 emotion\(s\) changed/);
});

test('psyche_config_set rejects direct state writes and applies personality overrides', async () => {
  const f = fixture();
  // Direct state writes are no longer a config field: rejected as unknown key.
  assert.equal((await runTool(f, 'psyche_config_set', { patch: { sleepiness: 42 } })).details.ok, false);
  const ok = await runTool(f, 'psyche_config_set', { patch: { personality: 'reactive', affect: { coupling: 0.3 } } });
  assert.equal(ok.details.ok, true);
  const s = await f.store.get('main');
  assert.equal(s.overrides.personality, 'reactive');
  assert.equal(s.overrides.affect.coupling, 0.3);
});

test('psyche_config_set rejects an unknown emotion id in dynamics', async () => {
  const f = fixture();
  const r = await runTool(f, 'psyche_config_set', { patch: { dynamics: { contempt: { halfLifeHours: 2 } } } });
  assert.equal(r.details.ok, false);
  assert.match(r.content[0].text, /dynamics key/);
});

test('psyche_config_query reports the core model and resolved rates', async () => {
  const f = fixture();
  const r = await runTool(f, 'psyche_config_query');
  assert.equal(r.details.ok, true);
  const text = r.content[0].text;
  assert.match(text, /Plutchik 8/);
  assert.match(text, /Big Five/i);
  assert.match(text, /tauWake/);
  assert.match(text, /Friction/);
  assert.equal(text.includes('disgustCfg'), false);
});

test('psyche_schedule_set/query round-trip an agent schedule', async () => {
  const f = fixture();
  const add = await runTool(f, 'psyche_schedule_set', {
    action: 'add',
    entries: [{ title: 'Rest', weekday: 1, start: '22:00', end: '23:00', kind: 'rest' }],
  });
  assert.equal(add.details.ok, true);
  assert.match(add.content[0].text, /ids:/);
  const s = await f.store.get('main');
  assert.equal(s.scheduleItems.length, 1);
  assert.ok(s.scheduleItems[0].id);
  const q = await runTool(f, 'psyche_schedule_query', { scope: 'agent', range: 'week' });
  assert.equal(q.details.ok, true);
  assert.match(q.content[0].text, /Rest/);
  assert.match(q.content[0].text, /kind rest/, 'query exposes activity kind');
});

test('psyche_event_query exposes cooldownDays and exclusiveGroup', async () => {
  const f = fixture();
  const add = await runTool(f, 'psyche_event_set', {
    action: 'add',
    entries: [{
      name: 'Test event', text: 'x', cron: '0 12 * * *', probability: 0.5,
      cooldownDays: 3, exclusiveGroup: 'testgrp', emotionDelta: { joy: 0.2 },
    }],
  });
  assert.equal(add.details.ok, true);
  const q = await runTool(f, 'psyche_event_query');
  assert.match(q.content[0].text, /cooldown 3d/);
  assert.match(q.content[0].text, /group testgrp/);
});

test('psyche_config_query exposes timezone and refreshMinutes', async () => {
  const f = fixture();
  const q = await runTool(f, 'psyche_config_query');
  assert.match(q.content[0].text, /Timezone:.*refresh \d+ min/);
});

test('psyche_feel reports applied deltas without debug residue', async () => {
  const f = fixture();
  const r = await runTool(f, 'psyche_feel', { deltas: { joy: 0.3, fear: -0.2 } });
  assert.equal(r.details.ok, true);
  const text = r.content[0].text;
  assert.match(text, /2 emotion\(s\) changed/);
  assert.match(text, /Joy \+0.3/);
  assert.match(text, /Fear -0.2/);
  assert.equal(text.includes('missing key'), false);
  assert.equal(text.includes('no noticeable change'), false);
});

test('psyche_schedule_set validates action and rejects an empty list', async () => {
  const f = fixture();
  assert.equal((await runTool(f, 'psyche_schedule_set', { action: 'bogus', entries: [] })).details.ok, false);
  assert.equal((await runTool(f, 'psyche_schedule_set', { action: 'add', entries: [] })).details.ok, false);
});

test('psyche_event_set/query round-trip an event with Plutchik ids', async () => {
  const f = fixture();
  const add = await runTool(f, 'psyche_event_set', {
    action: 'add',
    entries: [{ name: 'Good news', text: 'A small joy', cron: '0 9 * * *', emotionDelta: { anticipation: 0.5 } }],
  });
  assert.equal(add.details.ok, true);
  const q = await runTool(f, 'psyche_event_query');
  assert.equal(q.details.ok, true);
  assert.match(q.content[0].text, /Good news/);
  assert.match(q.content[0].text, /anticipation/);
});

test('psyche_event_set rejects an unknown emotion id', async () => {
  const f = fixture();
  const r = await runTool(f, 'psyche_event_set', {
    action: 'add',
    entries: [{ name: 'Bad', text: 'x', cron: '0 9 * * *', emotionDelta: { contempt: 0.5 } }],
  });
  assert.equal(r.details.ok, false);
  assert.match(r.content[0].text, /Unknown emotionDelta key/);
});

test('psyche_relation defines, reports, queries and forgets a partner through the facade', async () => {
  const f = fixture();
  const bad = await runTool(f, 'psyche_relation', { action: 'define', partnerId: '__proto__' });
  assert.equal(bad.details.ok, false, 'prototype keys are rejected');

  const defined = await runTool(f, 'psyche_relation', {
    action: 'define', partnerId: 'alice', label: 'romantic', anxiety: 0.6, avoidance: 0.2,
  });
  assert.equal(defined.details.ok, true);
  let st = await f.store.get('main');
  assert.equal(st.bridge.relations.alice.model, 'communal', 'label infers the Fiske model');
  assert.equal(st.bridge.relations.alice.orientation.anxiety, 0.6);
  assert.equal(st.bridge.activePartnerId, 'alice');

  const event = await runTool(f, 'psyche_relation', {
    action: 'event', partnerId: 'alice', event: 'disclosure',
  });
  assert.equal(event.details.ok, true);
  st = await f.store.get('main');
  assert.ok(st.bridge.relations.alice.closeness > 0, 'reciprocal disclosure builds closeness');
  assert.equal(st.bridge.relations.alice.interactions, 1);

  const query = await runTool(f, 'psyche_relation', { action: 'query' });
  assert.match(query.content[0].text, /alice/);
  assert.match(query.content[0].text, /communal/);

  const removed = await runTool(f, 'psyche_relation', { action: 'remove', partnerId: 'alice' });
  assert.equal(removed.details.ok, true);
  st = await f.store.get('main');
  assert.equal(st.bridge.relations.alice, undefined);
  assert.equal(st.bridge.activePartnerId, null);
});

test('psyche_state_reset scopes work and never mutate unrelated fields', async () => {
  const f = fixture();
  // Seed S and friction directly (reset only clears them).
  const st = await f.store.get('main');
  st.core.S = 60;
  st.core.friction = 20;
  await f.store.set('main', st);
  const r = await runTool(f, 'psyche_state_reset', { scope: 'irritation' });
  assert.equal(r.details.ok, true);
  const s = await f.store.get('main');
  assert.equal(s.core.friction, 0);
  assert.equal(s.core.S, 60, 'sleepiness untouched');
  const all = await runTool(f, 'psyche_state_reset', { scope: 'all' });
  assert.equal(all.details.ok, true);
  assert.equal((await f.store.get('main')).core.S, 10);
});
