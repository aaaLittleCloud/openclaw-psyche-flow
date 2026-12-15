import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTools } from '../src/tools.ts';
import { AgentStateStore } from '../src/state-store.ts';
import { resolveConfig } from '../src/config.ts';
import { defaultAgentState, resolveAgentState } from '../src/state.ts';

/** In-memory backend, verifies the store read/write path. */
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

test('configSet scope=agent changing emotions.updateEnabled does not lose custom categories', async () => {
  const cfg = resolveConfig({
    whitelist: ['main'],
    emotions: { categories: [{ id: 'joy', name: 'Joy', halfLifeHours: 2 }] },
  });
  const { store, mem } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; }, setSchedule: (items) => { currentCfg = { ...currentCfg, scheduleItems: items }; } },
    CTX,
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'agent', patch: { emotions: { updateEnabled: false } } });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.equal(st.emotionUpdate.updateEnabled, false);
  assert.equal(st.emotionCategories.find((c) => c.id === 'joy').halfLifeHours, 2, 'custom halfLifeHours should not be reset to default 4');
});

test('configSet scope=agent changing emotions.minTurns persists to the agent', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; }, setSchedule: (items) => { currentCfg = { ...currentCfg, scheduleItems: items }; } },
    CTX,
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'agent', patch: { emotions: { minTurns: 7 } } });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.equal(st.emotionUpdate.minTurns, 7, 'minTurns should persist with the emotions override');
});

test('configSet: scheduleTypes removed, ignored as unknown key and reported', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; }, setSchedule: (items) => { currentCfg = { ...currentCfg, scheduleItems: items }; } },
    CTX,
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'template', patch: { scheduleTypes: [{ id: 'work', sleepinessPerHour: 3 }] } });
  assert.equal(res.details.ok, false);
  assert.match(res.content[0].text, /unknown keys/);
});

test('psyche_state_reset builds the default state with the real agentId and restores the template initial sleepiness and emotions', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], initialSleepiness: 25, emotions: { categories: [{ id: 'joy', halfLifeHours: 2 }] } });
  const { store, mem } = makeStore(cfg);
  await store.set('main', { ...defaultAgentState('STALE', cfg), sleepiness: 80, emotions: { calm: 1, joy: 0, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 } });
  const tools = createTools(
    { store, getConfig: () => cfg, setConfig: () => {} },
    CTX,
  );
  const reset = tools.find((t) => t.name === 'psyche_state_reset');
  const res = await reset.execute('c1', {});
  assert.equal(res.details.ok, true);
  await store.flush('main'); // set is fire-and-forget; flush before asserting the persisted backend value
  const st = mem.get('agent:main');
  assert.equal(st.agentId, 'main', 'reset should keep the real agentId');
  assert.equal(st.sleepiness, 25, 'after reset, sleepiness should return to the template initialSleepiness');
  assert.equal(st.emotions.calm, 1, 'after reset, initial emotions should be fully calm');
  assert.equal(st.emotions.joy, 0, 'no baseline, non-calm emotions go to 0');
});

test('psyche_state_reset scope=emotions resets only emotions, leaves sleepiness/schedule/events', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], initialSleepiness: 10 });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.emotions = { joy: 0.5, sadness: 0, anger: 0, calm: 0.5, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  s.moodHistory = [{ at: Date.now(), reason: 'x' }];
  s.sleepiness = 60;
  s.sleepinessAt = Date.now();
  s.scheduleItems = [{ id: 'd1', title: 'Meal', weekday: 1, start: '12:00', end: '13:00', type: 'normal', note: '' }];
  s.activeEffects = [{ eventId: 'e', id: 'x', name: 'n', text: 't', endsAt: Date.now() + 1000 }];
  await store.set('main', s);

  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const reset = tools.find((t) => t.name === 'psyche_state_reset');
  const res = await reset.execute('c1', { scope: 'emotions' });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.ok(Math.abs(st.emotions.calm - 1) < 1e-9, 'emotions should be restored to fully calm');
  assert.deepEqual(st.moodHistory, [], 'emotion history should be cleared');
  assert.equal(st.sleepiness, 60, 'sleepiness should stay unchanged');
  assert.ok(st.scheduleItems.some((i) => i.id === 'd1'), 'user schedule should stay unchanged');
  assert.equal(st.scheduleItems.length, 1, 'respect user edits, do not force re-add default sleep');
  assert.equal(st.activeEffects.length, 1, 'event effects should stay unchanged');
});

test('psyche_state_reset scope=config resets only config params, leaves emotions/sleepiness/schedule', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], timezone: 'Asia/Shanghai', budgetChars: 1200 });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.timezone = 'UTC';
  s.budgetChars = 3000;
  s.sleepiness = 70;
  s.emotions = { joy: 0.4, sadness: 0, anger: 0, calm: 0.6, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  await store.set('main', s);

  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const reset = tools.find((t) => t.name === 'psyche_state_reset');
  const res = await reset.execute('c1', { scope: 'config' });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.equal(st.timezone, undefined, 'timezone override should revert to unset (not freeze the template value)');
  assert.equal(st.budgetChars, undefined, 'injection budget override should revert to unset');
  assert.equal(resolveAgentState(st, cfg).timezone, 'Asia/Shanghai', 'after resolution should fall back to the global timezone');
  assert.equal(resolveAgentState(st, cfg).budgetChars, 1200, 'after resolution should fall back to the global budget');
  assert.equal(st.sleepiness, 70, 'sleepiness should stay unchanged');
  assert.ok(Math.abs(st.emotions.calm - 0.6) < 1e-9, 'emotion distribution should stay unchanged');
});

test('scheduleSet scope=global allowed for a whitelisted agent', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; }, setSchedule: (items) => { currentCfg = { ...currentCfg, scheduleItems: items }; } },
    CTX,
  );
  const scheduleSet = tools.find((t) => t.name === 'psyche_schedule_set');
  const res = await scheduleSet.execute('c1', { action: 'add', scope: 'global', entries: [{ title: 'Meeting', weekday: 1, start: '09:00', end: '10:00', type: 'normal' }] });
  assert.equal(res.details.ok, true);
  assert.equal(currentCfg.scheduleItems.length, 1, 'global schedule should be written');
});

test('scheduleSet scope=global rejected for a non-whitelisted agent', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; }, setSchedule: (items) => { currentCfg = { ...currentCfg, scheduleItems: items }; } },
    { agentId: 'other', sessionKey: 'agent:other' },
  );
  const scheduleSet = tools.find((t) => t.name === 'psyche_schedule_set');
  const res = await scheduleSet.execute('c1', { action: 'add', scope: 'global', entries: [{ title: 'Meeting', weekday: 1, start: '09:00', end: '10:00', type: 'normal' }] });
  assert.equal(res.details.ok, false);
  assert.match(res.content[0].text, /Cannot determine the current agent/);
  assert.equal(currentCfg.scheduleItems.length, 0, 'global schedule should not be written');
});

test('scheduleSet without scope defaults to agent and does not write the global schedule', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; }, setSchedule: (items) => { currentCfg = { ...currentCfg, scheduleItems: items }; } },
    CTX,
  );
  const scheduleSet = tools.find((t) => t.name === 'psyche_schedule_set');
  const res = await scheduleSet.execute('c1', { action: 'add', entries: [{ title: 'Meeting', weekday: 1, start: '09:00', end: '10:00', type: 'normal' }] });
  assert.equal(res.details.ok, true);
  assert.equal(currentCfg.scheduleItems.length, 0, 'global schedule should stay empty when scope is omitted');
});

test('scheduleSet scope=global writes only the schedule, does not persist the whole template', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], budgetChars: 1200 });
  const { store } = makeStore(cfg);
  let currentCfg = cfg;
  let setConfigCalled = 0;
  const tools = createTools(
    {
      store,
      getConfig: () => currentCfg,
      setConfig: (n) => { setConfigCalled += 1; currentCfg = n; },
      setSchedule: (items) => { currentCfg = { ...currentCfg, scheduleItems: items }; },
    },
    CTX,
  );
  const scheduleSet = tools.find((t) => t.name === 'psyche_schedule_set');
  const res = await scheduleSet.execute('c1', { action: 'add', scope: 'global', entries: [{ title: 'Meeting', weekday: 1, start: '09:00', end: '10:00', type: 'normal' }] });
  assert.equal(res.details.ok, true);
  assert.equal(currentCfg.scheduleItems.length, 1, 'global schedule should be written');
  assert.equal(setConfigCalled, 0, 'scheduleSet should not call setConfig (i.e. not persist the whole template)');
  assert.equal(currentCfg.budgetChars, 1200, 'the template field budgetChars should not be changed by scheduleSet');
});

test('configSet scope=template allowed for a whitelisted agent', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; }, setSchedule: (items) => { currentCfg = { ...currentCfg, scheduleItems: items }; } },
    CTX,
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'template', patch: { timezone: 'UTC' } });
  assert.equal(res.details.ok, true);
  assert.equal(res.details.summary, 'Updated the global template (new agent initial values): timezone');
  assert.equal(currentCfg.timezone, 'UTC', 'template should be written');
});

test('scheduleQuery scope=global rejected for non-whitelisted agent', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  const tools = createTools(
    { store, getConfig: () => cfg, setConfig: () => {} },
    { agentId: 'other', sessionKey: 'agent:other' },
  );
  const scheduleQuery = tools.find((t) => t.name === 'psyche_schedule_query');
  const res = await scheduleQuery.execute('c1', { scope: 'global' });
  assert.equal(res.details.ok, false);
  assert.match(res.content[0].text, /Cannot determine the current agent/);
});

test('configSet scope=template rejected for non-whitelisted agent', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; }, setSchedule: (items) => { currentCfg = { ...currentCfg, scheduleItems: items }; } },
    { agentId: 'other', sessionKey: 'agent:other' },
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'template', patch: { timezone: 'UTC' } });
  assert.equal(res.details.ok, false);
  assert.match(res.content[0].text, /Cannot determine the current agent/);
  assert.equal(currentCfg.timezone, 'Asia/Shanghai', 'template should not be written');
});

test('AgentStateStore.get backfills a missing agentId (symmetric with set)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const dirty = defaultAgentState('main', cfg);
  dirty.agentId = '';
  mem.set('agent:main', dirty);
  const st = await store.get('main');
  assert.equal(st.agentId, 'main', 'the read state should backfill the real agentId');
});

test('withAgentLock serial chain cleans up its own lock after settle (locks no longer only grow)', async () => {
  const cfg = resolveConfig({});
  const { store } = makeStore(cfg);
  const out = await store.withAgentLock('main', async () => 42);
  assert.equal(out, 42);
  assert.equal(store.locks.size, 0, 'should delete itself after the chain tail settles');
  await store.withAgentLock('main', async () => {});
  await store.withAgentLock('main', async () => {});
  assert.equal(store.locks.size, 0, 'should still be empty after multiple serial calls');
});

test('configSet scope=agent initialSleepiness ignored (no longer a legacy alias for current sleepiness)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.sleepiness = 40;
  await store.set('main', s);
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; }, setSchedule: (items) => { currentCfg = { ...currentCfg, scheduleItems: items }; } },
    CTX,
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'agent', patch: { initialSleepiness: 80 } });
  assert.equal(res.details.ok, true);
  assert.match(res.content[0].text, /only applies to scope=template/);
  assert.equal(mem.get('agent:main').sleepiness, 40, 'current sleepiness should not be overwritten by initialSleepiness');
});

test('configSet scope=agent sets emotionGrowth (runtime drift, P1-1)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.emotionGrowth = {};
  await store.set('main', s);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'agent', patch: { emotionGrowth: { joy: 0.5, calm: 1, anger: 2, bogus: 9 } } });
  assert.equal(res.details.ok, true);
  assert.match(res.content[0].text, /emotionGrowth/);
  const st = mem.get('agent:main');
  assert.equal(st.emotionGrowth.joy, 0.5, 'emotionGrowth joy should be kept');
  assert.equal(st.emotionGrowth.anger, 1, 'emotionGrowth values should clamp to 1');
  assert.ok(!('calm' in st.emotionGrowth), 'calm has no growth rate and should be dropped');
  assert.ok(!('bogus' in st.emotionGrowth), 'unknown keys should be dropped');
});

// --- Regression: a manual emotionGrowth write is silently overwritten while auto update is on ---
test('configSet warns that manual emotionGrowth will be overwritten while auto update is on', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] }); // auto update defaults to on
  const { store } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'agent', patch: { emotionGrowth: { joy: 0.5 } } });
  assert.equal(res.details.ok, true);
  assert.match(res.content[0].text, /auto emotion update will overwrite/);
  assert.match(res.content[0].text, /updateEnabled=false/);
});

test('configSet does NOT warn about emotionGrowth when the same patch turns auto update off', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'agent', patch: { emotionGrowth: { joy: 0.5 }, emotions: { updateEnabled: false } } });
  assert.equal(res.details.ok, true);
  assert.doesNotMatch(res.content[0].text, /will be overwritten/);
  assert.equal(resolveAgentState(mem.get('agent:main'), cfg).emotionUpdate.updateEnabled, false, 'auto update really is off after the patch');
});

test('configSet does NOT warn when no emotionGrowth is written', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'agent', patch: { budgetChars: 1300 } });
  assert.equal(res.details.ok, true);
  assert.doesNotMatch(res.content[0].text, /will be overwritten/);
});

test('configSet scope=agent sets sleepinessRate (runtime field) and warns about auto-update overwrite', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'agent', patch: { sleepinessRate: -7 } });
  assert.equal(res.details.ok, true);
  assert.equal(mem.get('agent:main').sleepinessRate, -7);
  assert.match(res.content[0].text, /sleepinessRate.*overwrite/);
  // out-of-range is clamped
  await configSet.execute('c2', { scope: 'agent', patch: { sleepinessRate: 999 } });
  assert.equal(mem.get('agent:main').sleepinessRate, 20);
});

test('psyche_config_query reports debounce/minTurns/timeoutMs', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], emotions: { debounceMinutes: 5, minTurns: 6, timeoutMs: 12000 } });
  const { store } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const configQuery = tools.find((t) => t.name === 'psyche_config_query');
  const res = await configQuery.execute('c1', {});
  assert.equal(res.details.ok, true);
  const text = res.content[0].text;
  assert.match(text, /debounce 5 min/);
  assert.match(text, /trigger after ≥6 turns/);
  assert.match(text, /inference timeout 12s/);
});

test("configSet scope=agent partial patch does not overwrite the agent's custom categories (P0-5)", async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.emotionCategories = [{ id: 'joy', name: 'Joy', halfLifeHours: 2 }];
  await store.set('main', s);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'agent', patch: { emotions: { minConfidence: 77 } } });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.equal(st.emotionUpdate.minConfidence, 77, 'minConfidence should update');
  assert.equal(st.emotionCategories.find((c) => c.id === 'joy').halfLifeHours, 2, 'agent custom categories should not be reset to the global default (4)');
});

test('eventSet add without id: auto-generates id and writes (P1-8)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.randomEvents = [];
  await store.set('main', s);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const eventSet = tools.find((t) => t.name === 'psyche_event_set');
  const res = await eventSet.execute('c1', { action: 'add', entries: [{ name: 'Happy', text: 'Met something happy', cron: '0 12 * * *' }] });
  assert.equal(res.details.ok, true);
  assert.doesNotMatch(res.content[0].text, /Event invalid/);
  const evs = resolveAgentState(mem.get('agent:main'), cfg).randomEvents;
  assert.equal(evs.length, 1, 'new event should be written');
  assert.ok(evs[0].id, 'new event should auto-generate an id');
});

test('psyche_state_reset scope=emotions clears pendingExchange (T-13)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.pendingExchange = [{ at: Date.now(), text: 'buffered' }];
  await store.set('main', s);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const reset = tools.find((t) => t.name === 'psyche_state_reset');
  const res = await reset.execute('c1', { scope: 'emotions' });
  assert.equal(res.details.ok, true);
  assert.deepEqual(mem.get('agent:main').pendingExchange, [], 'resetting emotions should clear the pending buffer');
});

test('eventSet add keeps an explicit id (P1-4)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.randomEvents = [];
  await store.set('main', s);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const eventSet = tools.find((t) => t.name === 'psyche_event_set');
  const res = await eventSet.execute('c1', { action: 'add', entries: [{ id: 'my-custom-id', name: 'Happy', text: 'Met something happy', cron: '0 12 * * *' }] });
  assert.equal(res.details.ok, true);
  const evs = resolveAgentState(mem.get('agent:main'), cfg).randomEvents;
  assert.equal(evs.length, 1);
  assert.equal(evs[0].id, 'my-custom-id', 'explicit id should be kept, not overwritten by a UUID');
  assert.match(res.content[0].text, /my-custom-id/, 'summary should show the event id');
});

test('AgentStateStore.set: concurrent writes land in order, slow write does not overwrite fast write (P1-3)', async () => {
  const mem = new Map();
  let call = 0;
  const backend = {
    lookup: async (key) => mem.get(key),
    register: async (key, value) => {
      call += 1;
      if (call === 1) await new Promise((r) => setTimeout(r, 60)); // first write is slow
      mem.set(key, value);
    },
    registerIfAbsent: async (key, value) => { if (mem.has(key)) return false; mem.set(key, value); return true; },
  };
  const store = new AgentStateStore(backend);
  store.set('main', { ...defaultAgentState('main'), sleepiness: 11 });
  store.set('main', { ...defaultAgentState('main'), sleepiness: 22 });
  await store.flush('main');
  assert.equal(mem.get('agent:main').sleepiness, 22, 'the backend should end up as the last write 22, not 11 overwritten by the slow write');
});

test('AgentStateStore.set: a permanently hanging first register does not deadlock later writes (self-healing, P1)', async () => {
  const mem = new Map();
  let call = 0;
  const backend = {
    lookup: async (key) => mem.get(key),
    register: async (key, value) => {
      call += 1;
      if (call === 1) return new Promise(() => {}); // first permanently hangs, never resolves
      mem.set(key, value);
    },
    registerIfAbsent: async (key, value) => { if (mem.has(key)) return false; mem.set(key, value); return true; },
  };
  const store = new AgentStateStore(backend, undefined, 20);
  store.set('main', { ...defaultAgentState('main'), sleepiness: 11 });
  store.set('main', { ...defaultAgentState('main'), sleepiness: 22 });
  await store.flush('main', 500);
  assert.equal(mem.get('agent:main').sleepiness, 22, 'the hanging first write should not block the second write from persisting');
});

test('AgentStateStore.set: does not await the backend, slow write does not add caller latency', async () => {
  let release;
  const mem = new Map();
  const backend = {
    lookup: async (key) => mem.get(key),
    register: async (key, value) => {
      await new Promise((r) => { release = r; });
      mem.set(key, value);
    },
    registerIfAbsent: async (key, value) => { if (mem.has(key)) return false; mem.set(key, value); return true; },
  };
  const store = new AgentStateStore(backend, undefined, 100);
  const t0 = Date.now();
  await store.set('main', { ...defaultAgentState('main'), sleepiness: 33 });
  assert.ok(Date.now() - t0 < 50, 'set should return immediately, not wait for the backend');
  release();
  await store.flush('main', 200);
  assert.equal(mem.get('agent:main').sleepiness, 33);
});

test("AgentStateStore.flushAll: waits for all agents' pending writes to settle (graceful shutdown)", async () => {
  const releases = [];
  const mem = new Map();
  const backend = {
    lookup: async (key) => mem.get(key),
    register: async (key, value) => {
      await new Promise((r) => { releases.push(r); });
      mem.set(key, value);
    },
    registerIfAbsent: async (key, value) => { if (mem.has(key)) return false; mem.set(key, value); return true; },
  };
  const store = new AgentStateStore(backend);
  store.set('a', { ...defaultAgentState('a'), sleepiness: 11 });
  store.set('b', { ...defaultAgentState('b'), sleepiness: 22 });
  await new Promise((r) => setTimeout(r, 10)); // let both writes enter the hanging register
  assert.equal(mem.size, 0, 'both writes are still hanging, not yet persisted');

  const flushed = store.flushAll(1000);
  await new Promise((r) => setTimeout(r, 10)); // let flushAll enter polling
  releases.forEach((r) => r()); // release the hanging writes
  await flushed;

  assert.equal(mem.get('agent:a').sleepiness, 11);
  assert.equal(mem.get('agent:b').sleepiness, 22);
});

test('AgentStateStore.flushAll: waits for timed-out orphan writes to land before returning (does not lose the last write, P0)', async () => {
  const mem = new Map();
  let call = 0;
  const backend = {
    lookup: async (key) => mem.get(key),
    register: async (key, value) => {
      call += 1;
      if (call === 1) await new Promise((r) => setTimeout(r, 50)); // slow write 50ms, exceeds writeTimeout 20ms
      mem.set(key, value);
    },
    registerIfAbsent: async (key, value) => { if (mem.has(key)) return false; mem.set(key, value); return true; },
  };
  const store = new AgentStateStore(backend, undefined, 20);
  store.set('main', { ...defaultAgentState('main'), sleepiness: 11 });
  await store.flushAll(1000);
  assert.equal(mem.get('agent:main').sleepiness, 11, 'flushAll should wait for the timed-out orphan write to land, not just check the queue flag');
});

test('AgentStateStore.set: a slow write past timeout does not overwrite a later fast write (P0 reorder)', async () => {
  const mem = new Map();
  let call = 0;
  const backend = {
    lookup: async (key) => mem.get(key),
    register: async (key, value) => {
      call += 1;
      if (call === 1) await new Promise((r) => setTimeout(r, 30)); // slow write 30ms, writeTimeout 20ms, remaining 10ms < 20ms
      mem.set(key, value);
    },
    registerIfAbsent: async (key, value) => { if (mem.has(key)) return false; mem.set(key, value); return true; },
  };
  const store = new AgentStateStore(backend, undefined, 20);
  store.set('main', { ...defaultAgentState('main'), sleepiness: 11 });
  store.set('main', { ...defaultAgentState('main'), sleepiness: 22 });
  await store.flushAll(1000);
  assert.equal(mem.get('agent:main').sleepiness, 22, 'the late landing of a slow write should not overwrite a newer value (strictly serial)');
});

test('psyche_state_reset scope=config also bumps resetEpoch (in-flight inference fails the stale check)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.emotionUpdate = { updateEnabled: false, debounceMinutes: 2, timeoutMs: 8000, minConfidence: 50, minTurns: 3 };
  s.resetEpoch = 5;
  await store.set('main', s);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const reset = tools.find((t) => t.name === 'psyche_state_reset');
  const res = await reset.execute('c1', { scope: 'config' });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.equal(st.resetEpoch, 6, 'scope=config should bump the epoch when deleting emotionUpdate/emotionCategories');
});

test('scheduleSet scope=agent remove all entries leaves the schedule empty (no default re-add)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.scheduleItems = [
    { id: 'a', title: 'A', weekday: 1, start: '09:00', end: '10:00', note: '' },
    { id: 'b', title: 'B', weekday: 2, start: '11:00', end: '12:00', note: '' },
  ];
  await store.set('main', s);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const scheduleSet = tools.find((t) => t.name === 'psyche_schedule_set');
  const res = await scheduleSet.execute('c1', { action: 'remove', scope: 'agent', entries: [{ id: 'a' }, { id: 'b' }] });
  assert.equal(res.details.ok, true);
  assert.equal(mem.get('agent:main').scheduleItems.length, 0, 'stays empty after removing all');
});

test('eventSet add rejects a reserved id (__proto__)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.randomEvents = [];
  await store.set('main', s);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const eventSet = tools.find((t) => t.name === 'psyche_event_set');
  const res = await eventSet.execute('c1', { action: 'add', entries: [{ id: '__proto__', name: 'X', text: 'x', cron: '0 12 * * *' }] });
  assert.equal(res.details.ok, false);
  assert.match(res.content[0].text, /reserved/);
});

test('psyche_config_query shows recent emotion changes (moodHistory reader)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.moodHistory = [
    { at: Date.now(), reason: 'Auto emotion update (confidence 100%)' },
    { at: Date.now() - 3600e3, reason: 'Auto emotion update (confidence 80%)' },
  ];
  await store.set('main', s);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const configQuery = tools.find((t) => t.name === 'psyche_config_query');
  const res = await configQuery.execute('c1', {});
  assert.equal(res.details.ok, true);
  const text = res.content[0].text;
  assert.match(text, /Recent emotion changes:/);
  assert.match(text, /Auto emotion update/);
});

test('configSet scope=template warns when writing fields locked in openclaw.json (P1)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], budgetChars: 1200 });
  const { store } = makeStore(cfg);
  const tools = createTools(
    { store, getConfig: () => cfg, setConfig: () => {}, setSchedule: () => {}, getLockedTemplateFields: () => new Set(['budgetChars']) },
    CTX,
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'template', patch: { budgetChars: 2000 } });
  assert.equal(res.details.ok, true);
  assert.match(res.content[0].text, /budgetChars.*openclaw\.json/);
});

// --- sleepinessCfg is flat now: a partial patch keeps other fields; no drift table to preserve ---
test('configSet scope=agent/template partial sleepinessCfg patch keeps the other fields', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], sleepinessCfg: { drainPerReplyChar: 0.05 } });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.sleepinessCfg = { drainPerReplyChar: 0.05 };
  await store.set('main', s);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  // agent scope: a patch with an unknown key is sanitized away, effective config inherited on read
  const res = await configSet.execute('c1', { scope: 'agent', patch: { sleepinessCfg: { legacyDrift: { work: 5 } } } });
  assert.equal(res.details.ok, true);
  assert.deepEqual(mem.get('agent:main').sleepinessCfg, { drainPerReplyChar: 0.05 });
});

test('configSet scope=template partial sleepinessCfg patch preserves the global drain value', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], sleepinessCfg: { drainPerReplyChar: 0.05 } });
  const { store } = makeStore(cfg);
  let nextCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => nextCfg, setConfig: (n) => { nextCfg = n; }, setSchedule: () => {} },
    CTX,
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'template', patch: { sleepinessCfg: { drainPerReplyChar: 0.02 } } });
  assert.equal(res.details.ok, true);
  assert.equal(nextCfg.sleepinessCfg.drainPerReplyChar, 0.02);
});

// --- Regression: admin-pinned scheduleItems must warn, never silently lose a global schedule write ---
test('scheduleSet scope=global warns when scheduleItems is locked in openclaw.json', async () => {
  const adminItems = [{ id: 'admin', title: 'Admin', weekday: 1, start: '09:00', end: '10:00', type: 'work', note: '' }];
  const cfg = resolveConfig({ whitelist: ['main'], scheduleItems: adminItems });
  const { store } = makeStore(cfg);
  let currentCfg = cfg;
  const tools = createTools(
    {
      store,
      getConfig: () => currentCfg,
      setConfig: () => {},
      setSchedule: (items) => { currentCfg = { ...currentCfg, scheduleItems: items }; },
      getLockedTemplateFields: () => new Set(['scheduleItems']),
    },
    CTX,
  );
  const scheduleSet = tools.find((t) => t.name === 'psyche_schedule_set');
  const res = await scheduleSet.execute('c1', { action: 'add', scope: 'global', entries: [{ title: 'New', weekday: 2, start: '11:00', end: '12:00', type: 'normal' }] });
  assert.equal(res.details.ok, true);
  assert.match(res.content[0].text, /scheduleItems.*openclaw\.json/);
  assert.match(res.content[0].text, /overridden/);
  assert.ok(currentCfg.scheduleItems.some((i) => i.title === 'New'), 'the in-memory write still takes effect this round');
});

test('scheduleSet scope=global gives no lock warning when scheduleItems is not admin-locked', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  let currentCfg = cfg;
  const tools = createTools(
    {
      store,
      getConfig: () => currentCfg,
      setConfig: () => {},
      setSchedule: (items) => { currentCfg = { ...currentCfg, scheduleItems: items }; },
      getLockedTemplateFields: () => new Set(),
    },
    CTX,
  );
  const scheduleSet = tools.find((t) => t.name === 'psyche_schedule_set');
  const res = await scheduleSet.execute('c1', { action: 'add', scope: 'global', entries: [{ title: 'New', weekday: 2, start: '11:00', end: '12:00', type: 'normal' }] });
  assert.equal(res.details.ok, true);
  assert.doesNotMatch(res.content[0].text, /openclaw\.json/);
});

// --- Regression: duplicate explicit event ids must fail loudly, never silently drop the new event ---

test('eventSet add rejects a duplicate explicit id instead of reporting success and dropping it on reload', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const initial = defaultAgentState('main', cfg);
  initial.randomEvents = [{ id: 'dup', name: 'Old', text: 'old', cron: '0 9 * * *', probability: 0.5, cooldownDays: 1, durationMinutes: 60, exclusiveGroup: '' }];
  await store.set('main', initial);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const eventSet = tools.find((t) => t.name === 'psyche_event_set');
  const res = await eventSet.execute('c1', { action: 'add', entries: [{ id: 'dup', name: 'New', text: 'new', cron: '0 10 * * *' }] });
  // eventSet reports per-entry problems in the summary (it does not flip details.ok on partial failure).
  // What matters: the collision is surfaced to the caller, and the new event is NOT silently accepted.
  assert.match(res.content[0].text, /already exists/);
  assert.match(res.content[0].text, /update/);
  assert.doesNotMatch(res.content[0].text, /Added 1 event\(s\)/, 'must not claim the duplicate was added');
  // The original event must survive unchanged; no duplicate was appended and nothing was silently dropped.
  const evs = resolveAgentState(mem.get('agent:main'), cfg).randomEvents;
  assert.equal(evs.length, 1);
  assert.equal(evs[0].name, 'Old', 'the original event should be untouched');
});

test('eventSet add accepts a distinct explicit id (control for the duplicate-id rejection)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const initial = defaultAgentState('main', cfg);
  initial.randomEvents = [{ id: 'one', name: 'One', text: 'one', cron: '0 9 * * *', probability: 0.5, cooldownDays: 1, durationMinutes: 60, exclusiveGroup: '' }];
  await store.set('main', initial);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const eventSet = tools.find((t) => t.name === 'psyche_event_set');
  const res = await eventSet.execute('c1', { action: 'add', entries: [{ id: 'two', name: 'Two', text: 'two', cron: '0 10 * * *' }] });
  assert.equal(res.details.ok, true);
  const evs = resolveAgentState(mem.get('agent:main'), cfg).randomEvents;
  assert.equal(evs.length, 2);
  assert.ok(evs.some((e) => e.id === 'two'));
});

// --- Regression: non-emotion tool writes must not reset the emotion-decay clock (updatedAt) ---

test('configSet/scheduleSet/eventSet do not reset updatedAt (emotion-decay clock)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], allSessions: true });
  const { store, mem } = makeStore(cfg);
  const oldTs = Date.now() - 4 * 3600e3;
  const tools = createTools(
    { store, getConfig: () => cfg, setConfig: () => {}, setSchedule: () => {} },
    CTX,
  );

  // configSet
  const s1 = defaultAgentState('main', cfg);
  s1.updatedAt = oldTs;
  await store.set('main', s1);
  await tools.find((t) => t.name === 'psyche_config_set').execute('c1', { scope: 'agent', patch: { budgetChars: 1300 } });
  assert.equal(mem.get('agent:main').updatedAt, oldTs, 'configSet must not reset updatedAt');

  // eventSet
  const s2 = defaultAgentState('main', cfg);
  s2.updatedAt = oldTs;
  await store.set('main', s2);
  await tools.find((t) => t.name === 'psyche_event_set').execute('c2', { action: 'add', entries: [{ name: 'E', text: 'e', cron: '0 9 * * *' }] });
  assert.equal(mem.get('agent:main').updatedAt, oldTs, 'eventSet must not reset updatedAt');

  // scheduleSet (scope=agent)
  const s3 = defaultAgentState('main', cfg);
  s3.updatedAt = oldTs;
  await store.set('main', s3);
  await tools.find((t) => t.name === 'psyche_schedule_set').execute('c3', { action: 'add', scope: 'agent', entries: [{ title: 'T', start: '10:00', end: '11:00', type: 'work' }] });
  assert.equal(mem.get('agent:main').updatedAt, oldTs, 'scheduleSet must not reset updatedAt');
});

test('stateReset resets updatedAt only for emotions/all, not sleepiness/schedule/events/config', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const reset = tools.find((t) => t.name === 'psyche_state_reset');
  const oldTs = Date.now() - 4 * 3600e3;

  for (const scope of ['sleepiness', 'schedule', 'events', 'config']) {
    const s = defaultAgentState('main', cfg);
    s.updatedAt = oldTs;
    await store.set('main', s);
    const res = await reset.execute('c1', { scope });
    assert.equal(res.details.ok, true);
    assert.equal(mem.get('agent:main').updatedAt, oldTs, `stateReset scope=${scope} must not reset updatedAt`);
  }

  // emotions: clock should start fresh (close to now)
  const se = defaultAgentState('main', cfg);
  se.updatedAt = oldTs;
  await store.set('main', se);
  const before = Date.now();
  const res = await reset.execute('c1', { scope: 'emotions' });
  assert.equal(res.details.ok, true);
  const after = mem.get('agent:main').updatedAt;
  assert.ok(after >= before && after <= Date.now() + 1000, `stateReset scope=emotions should reset updatedAt to now, got ${after}`);
});
