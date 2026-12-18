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

test('configSet scope=agent partial emotions patch keeps custom categories', async () => {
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
  const res = await configSet.execute('c1', { scope: 'agent', patch: { emotions: { categories: [{ id: 'joy', name: 'Joy', halfLifeHours: 2 }] } } });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.equal(st.emotionCategories.find((c) => c.id === 'joy').halfLifeHours, 2, 'custom halfLifeHours should not be reset to the default');
});

test('configSet: unknown emotion config fields are ignored', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; }, setSchedule: (items) => { currentCfg = { ...currentCfg, scheduleItems: items }; } },
    CTX,
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'agent', patch: { emotions: { bogusA: 7, bogusB: 0.5 } } });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.equal('bogusA' in st, false);
  assert.equal(st.emotionCategories.length, 8, 'categories fall back to the 8 defaults');
});

test('configSet: unknown template fields are ignored and reported', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; }, setSchedule: (items) => { currentCfg = { ...currentCfg, scheduleItems: items }; } },
    CTX,
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'global', patch: { bogusField: [{ id: 'work' }] } });
  assert.equal(res.details.ok, false);
  assert.match(res.content[0].text, /unknown keys/);
});

test('psyche_state_reset builds the default state with the real agentId and restores the template initial sleepiness and emotions', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], initialSleepiness: 25, emotions: { categories: [{ id: 'joy', halfLifeHours: 2 }] } });
  const { store, mem } = makeStore(cfg);
  await store.set('main', { ...defaultAgentState('agent-x', cfg), sleepiness: 80, emotions: { calm: 1, joy: 0, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 } });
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
  assert.equal(st.sleepiness, 60, 'sleepiness should stay unchanged');
  assert.ok(st.scheduleItems.some((i) => i.id === 'd1'), 'user schedule should stay unchanged');
  assert.equal(st.scheduleItems.length, 1, 'respect user edits, do not force re-add default sleep');
  assert.equal(st.activeEffects.length, 1, 'event effects should stay unchanged');
});

test('psyche_state_reset scope=config resets only config params, leaves emotions/sleepiness/schedule', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], timezone: 'Asia/Shanghai', injectionMode: 'max' });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.timezone = 'UTC';
  s.sleepiness = 70;
  s.emotions = { joy: 0.4, sadness: 0, anger: 0, calm: 0.6, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  await store.set('main', s);

  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const reset = tools.find((t) => t.name === 'psyche_state_reset');
  const res = await reset.execute('c1', { scope: 'config' });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.equal(st.timezone, undefined, 'timezone override should revert to unset (not freeze the template value)');
  assert.equal(resolveAgentState(st, cfg).timezone, 'Asia/Shanghai', 'after resolution should fall back to the global timezone');
  assert.equal(cfg.injectionMode, 'max', 'injectionMode remains a global setting through resets');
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
  const res = await scheduleSet.execute('c1', { action: 'add', scope: 'global', entries: [{ title: 'Meeting', weekday: 1, start: '09:00', end: '10:00', type: 'normal', sleepinessRate: 0 }] });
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
  const res = await scheduleSet.execute('c1', { action: 'add', scope: 'global', entries: [{ title: 'Meeting', weekday: 1, start: '09:00', end: '10:00', type: 'normal', sleepinessRate: 0 }] });
  assert.equal(res.details.ok, false);
  assert.match(res.content[0].text, /not on the psyche-flow whitelist/i);
  assert.equal(currentCfg.scheduleItems.length, 0, 'global schedule should not be written');
});

test('non-whitelisted denial explains both fixes (join whitelist or remove tools)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  const tools = createTools(
    { store, getConfig: () => cfg, setConfig: () => {}, setSchedule: () => {} },
    { agentId: 'other', sessionKey: 'agent:other' },
  );
  const query = tools.find((t) => t.name === 'psyche_schedule_query');
  const res = await query.execute('c1', { scope: 'global' });
  assert.equal(res.details.ok, false);
  assert.match(res.content[0].text, /not on the psyche-flow whitelist/i);
  assert.match(res.content[0].text, /whitelist in openclaw\.json/i, 'should explain how to join the whitelist');
  assert.match(res.content[0].text, /remove the psyche-flow tools from your tool allowlist/i, 'should offer removing the tools as the alternative');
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
  const res = await scheduleSet.execute('c1', { action: 'add', entries: [{ title: 'Meeting', weekday: 1, start: '09:00', end: '10:00', type: 'normal', sleepinessRate: 0 }] });
  assert.equal(res.details.ok, true);
  assert.equal(currentCfg.scheduleItems.length, 0, 'global schedule should stay empty when scope is omitted');
});

test('scheduleSet scope=global writes only the schedule, does not persist the whole template', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], injectionMode: 'max' });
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
  const res = await scheduleSet.execute('c1', { action: 'add', scope: 'global', entries: [{ title: 'Meeting', weekday: 1, start: '09:00', end: '10:00', type: 'normal', sleepinessRate: 0 }] });
  assert.equal(res.details.ok, true);
  assert.equal(currentCfg.scheduleItems.length, 1, 'global schedule should be written');
  assert.equal(setConfigCalled, 0, 'scheduleSet should not call setConfig (i.e. not persist the whole template)');
  assert.equal(currentCfg.injectionMode, 'max', 'the global injectionMode should not be changed by scheduleSet');
});

test('configSet scope=global allowed for a whitelisted agent', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; }, setSchedule: (items) => { currentCfg = { ...currentCfg, scheduleItems: items }; } },
    CTX,
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'global', patch: { timezone: 'UTC' } });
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
  assert.match(res.content[0].text, /not on the psyche-flow whitelist/i);
});

test('configSet scope=global rejected for non-whitelisted agent', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  let currentCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; }, setSchedule: (items) => { currentCfg = { ...currentCfg, scheduleItems: items }; } },
    { agentId: 'other', sessionKey: 'agent:other' },
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'global', patch: { timezone: 'UTC' } });
  assert.equal(res.details.ok, false);
  assert.match(res.content[0].text, /not on the psyche-flow whitelist/i);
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

test('withAgentLock serial chain cleans up its own lock after settle', async () => {
  const cfg = resolveConfig({});
  const { store } = makeStore(cfg);
  const out = await store.withAgentLock('main', async () => 42);
  assert.equal(out, 42);
  assert.equal(store.locks.size, 0, 'should delete itself after the chain tail settles');
  await store.withAgentLock('main', async () => {});
  await store.withAgentLock('main', async () => {});
  assert.equal(store.locks.size, 0, 'should still be empty after multiple serial calls');
});

test('configSet scope=agent keeps initialSleepiness template-only', async () => {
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
  assert.match(res.content[0].text, /only applies to scope=global/);
  assert.equal(mem.get('agent:main').sleepiness, 40, 'current sleepiness should not be overwritten by initialSleepiness');
});

test('configSet: unknown rate/growth fields are ignored', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'agent', patch: { emotionGrowth: { joy: 0.5 }, sleepinessRate: -7 } });
  assert.equal(res.details.ok, false);
  assert.match(res.content[0].text, /No modifiable fields/);
  assert.equal('emotionGrowth' in mem.get('agent:main'), false);
  assert.equal('sleepinessRate' in mem.get('agent:main'), false);
});

test('configSet: a normal field edit reports success without an overwrite warning', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'agent', patch: { timezone: 'UTC' } });
  assert.equal(res.details.ok, true);
  assert.doesNotMatch(res.content[0].text, /will be overwritten|updateEnabled/);
});

test('configSet cannot change injectionMode (global-only, both scopes)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], injectionMode: 'max' });
  const { store, mem } = makeStore(cfg);
  let currentCfg = cfg;
  await store.set('main', defaultAgentState('main', cfg));
  const tools = createTools(
    { store, getConfig: () => currentCfg, setConfig: (n) => { currentCfg = n; }, setSchedule: () => {} },
    CTX,
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  for (const scope of ['agent', 'global']) {
    const res = await configSet.execute('c1', { scope, patch: { injectionMode: 'lean', budgetChars: 300 } });
    assert.equal(res.details.ok, false, `${scope}: budget fields are not modifiable`);
    assert.match(res.content[0].text, /No modifiable fields/);
  }
  assert.equal(currentCfg.injectionMode, 'max', 'global mode unchanged');
  assert.equal('budgetChars' in mem.get('agent:main'), false, 'legacy budget never written to agent state');
});

test('psyche_config_query reports the current state model', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], injectionMode: 'lean' });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  await store.set('main', s);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const configQuery = tools.find((t) => t.name === 'psyche_config_query');
  const res = await configQuery.execute('c1', {});
  assert.equal(res.details.ok, true);
  const text = res.content[0].text;
  assert.doesNotMatch(text, /debounce|minTurns|inference timeout|reported rate/);
  assert.match(text, /psyche_feel/);
  assert.match(text, /schedule/i);
  assert.match(text, /Injection mode: lean \(1200 chars/);
  assert.match(text, /refresh interval: 5 min/);
  assert.match(text, /Emotion half-lives \(7 non-calm emotions\): joy 1\.5h.*sadness 8h/);
  assert.match(text, /Calm: remainder share = 1 − sum\(other 7\); no half-life, not configurable and never set via psyche_feel/);
  assert.doesNotMatch(text, /calm none/);
  assert.match(text, /Emotion accrual: disgust \(aversion\/annoyance\) \+0\.05% per text char; \+0\.05% per voice char; \+0\.02% per sticker; \+1% per other media item \(saturating transfer from calm/);
  assert.match(text, /Sleepiness: text \+0\.02\/char; voice \+0\.02\/char; sticker \+0\.01\/item; other media \+0\.5\/item/);
  assert.match(text, /Voice output: off/);
  assert.match(text, /Sticker output: off/);
  assert.match(text, /Whitelist: main \(editable only in openclaw\.json\)/, 'whitelist entries are visible, not just a count');
});

test('configSet: stickersOutput is an agent-only switch', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  let nextCfg = cfg;
  const tools = createTools({ store, getConfig: () => nextCfg, setConfig: (n) => { nextCfg = n; } }, CTX);
  const configSet = tools.find((t) => t.name === 'psyche_config_set');

  const agentRes = await configSet.execute('c1', { scope: 'agent', patch: { stickersOutput: true } });
  assert.equal(agentRes.details.ok, true);
  assert.equal(mem.get('agent:main').stickersOutput, true);
  assert.match(agentRes.content[0].text, /stickersOutput/);

  const templateRes = await configSet.execute('c2', { scope: 'global', patch: { stickersOutput: true } });
  assert.equal(templateRes.details.ok, true);
  assert.equal(nextCfg.stickersOutput, false, 'stickersOutput never enters the template');
  assert.match(templateRes.content[0].text, /stickersOutput/);
});

test("configSet scope=agent partial patch does not overwrite the agent's custom categories (P0-5)", async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.emotionCategories = [{ id: 'joy', name: 'Joy', halfLifeHours: 2 }];
  await store.set('main', s);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'agent', patch: { timezone: 'UTC' } });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.equal(st.timezone, 'UTC');
  assert.equal(st.emotionCategories.find((c) => c.id === 'joy').halfLifeHours, 2, 'agent custom categories untouched by unrelated patch');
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

test('eventSet rejects out-of-range numbers instead of silently clamping', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.randomEvents = [];
  await store.set('main', s);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const eventSet = tools.find((t) => t.name === 'psyche_event_set');
  const bad = [
    { field: { probability: 2 }, frag: 'probability must be a number in 0..1' },
    { field: { durationMinutes: -5 }, frag: 'durationMinutes must be a number in 1..1440' },
    { field: { cooldownDays: 99 }, frag: 'cooldownDays must be a number in 0..30' },
    { field: { sleepinessDelta: 999 }, frag: 'sleepinessDelta must be a number in -100..100' },
    { field: { emotionDelta: { joy: 5 } }, frag: 'emotionDelta.joy must be in -1..1' },
    { field: { emotionDelta: { joy: 0.1, sadness: 0.1, anger: 0.1, fear: 0.1 } }, frag: 'at most 3 emotions' },
  ];
  for (const item of bad) {
    const res = await eventSet.execute('c1', {
      action: 'add', entries: [{ name: 'X', text: 'x', cron: '0 9 * * *', ...item.field }],
    });
    const report = JSON.stringify(res.details);
    assert.ok(report.includes('Event invalid') || report.includes(item.frag),
      'must reject ' + JSON.stringify(item.field) + ', got: ' + report);
  }
  assert.equal(resolveAgentState(mem.get('agent:main'), cfg).randomEvents.length, 0,
    'no out-of-range event written');
});

test('psyche_state_reset scope=emotions resets distribution (T-13)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.emotions = { calm: 0, joy: 1, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  await store.set('main', s);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const reset = tools.find((t) => t.name === 'psyche_state_reset');
  const res = await reset.execute('c1', { scope: 'emotions' });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.equal(st.emotions.calm, 1, 'emotions reset to fully calm');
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

test('psyche_feel: a reported near-tie is sharpened once in the persisted state', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.emotions = { joy: 0.2, sadness: 0.2, anger: 0, calm: 0.6, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  s.updatedAt = Date.now();
  await store.set('main', s);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const feel = tools.find((t) => t.name === 'psyche_feel');
  // Normalized tanh(2.5·0.095) ≈ 0.236 → anger 0.236 vs joy/sadness 0.20 → r ≈ 1.18, inside the sharpening zone.
  const res = await feel.execute('c1', { deltas: { anger: 0.095 } });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  const values = [st.emotions.joy, st.emotions.anger].sort((a, b) => b - a);
  assert.ok(values[0] / values[1] >= 1.2 - 1e-9, `top-two ratio should be ≥1.2, got ${values[0] / values[1]}`);
  assert.ok(Math.abs(Object.values(st.emotions).reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.match(res.content[0].text, /ease its opposite|Recorded your inner state/);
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

test('psyche_state_reset scope=config deletes config overrides so they fall back to global', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.timezone = 'Asia/Tokyo';
  s.emotionCategories = [{ id: 'joy', name: 'Joy', halfLifeHours: 2 }];
  await store.set('main', s);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const reset = tools.find((t) => t.name === 'psyche_state_reset');
  const res = await reset.execute('c1', { scope: 'config' });
  assert.equal(res.details.ok, true);
  const st = mem.get('agent:main');
  assert.equal('timezone' in st, false);
  assert.equal('emotionCategories' in st, false);
  assert.equal('resetEpoch' in st, false);
});

test('scheduleSet scope=agent remove all entries leaves the schedule empty', async () => {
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

test('psyche_config_query reports the current settings without a change-history section', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const configQuery = tools.find((t) => t.name === 'psyche_config_query');
  const res = await configQuery.execute('c1', {});
  assert.equal(res.details.ok, true);
  assert.doesNotMatch(res.content[0].text, /Recent emotion changes:/);
});

test('configSet scope=global warns when writing fields locked in openclaw.json (P1)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], timezone: 'Asia/Shanghai' });
  const { store } = makeStore(cfg);
  const tools = createTools(
    { store, getConfig: () => cfg, setConfig: () => {}, setSchedule: () => {}, getLockedTemplateFields: () => new Set(['timezone']) },
    CTX,
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'global', patch: { timezone: 'UTC' } });
  assert.equal(res.details.ok, true);
  assert.match(res.content[0].text, /timezone.*openclaw\.json/);
});

// --- sleepinessCfg is flat: a partial patch keeps the other three rates; no drift table to preserve ---
test('configSet scope=agent/template partial sleepinessCfg patch keeps the other fields', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], sleepinessCfg: { drainPerReplyChar: 0.05 } });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.sleepinessCfg = { drainPerReplyChar: 0.05 };
  await store.set('main', s);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  // agent scope: a patch with an unknown key is sanitized away, effective config inherited on read
  const res = await configSet.execute('c1', { scope: 'agent', patch: { sleepinessCfg: { bogusField: { work: 5 } } } });
  assert.equal(res.details.ok, true);
  assert.deepEqual(mem.get('agent:main').sleepinessCfg, {
    drainPerReplyChar: 0.05, voiceDrainPerChar: 0.02,
    stickerDrainPerItem: 0.01, mediaDrainPerItem: 0.5,
  });
});

test('configSet scope=global partial sleepinessCfg patch preserves the global drain value', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], sleepinessCfg: { drainPerReplyChar: 0.05 } });
  const { store } = makeStore(cfg);
  let nextCfg = cfg;
  const tools = createTools(
    { store, getConfig: () => nextCfg, setConfig: (n) => { nextCfg = n; }, setSchedule: () => {} },
    CTX,
  );
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'global', patch: { sleepinessCfg: { drainPerReplyChar: 0.02 } } });
  assert.equal(res.details.ok, true);
  assert.equal(nextCfg.sleepinessCfg.drainPerReplyChar, 0.02);
});

test('configSet: disgustCfg is writable, partially merged and strictly validated', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], disgustCfg: { textPerChar: 0.1 } });
  const { store, mem } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const res = await configSet.execute('c1', { scope: 'agent', patch: { disgustCfg: { stickerPerItem: 0.05 } } });
  assert.equal(res.details.ok, true);
  assert.deepEqual(mem.get('agent:main').disgustCfg, {
    textPerChar: 0.1, voicePerChar: 0.05, stickerPerItem: 0.05, mediaPerItem: 1,
  });
  const bad = await configSet.execute('c2', { patch: { disgustCfg: { textPerChar: -1 } } });
  assert.equal(bad.details.ok, false);
  assert.match(bad.content[0].text, /disgustCfg\.textPerChar/);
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
  const res = await scheduleSet.execute('c1', { action: 'add', scope: 'global', entries: [{ title: 'New', weekday: 2, start: '11:00', end: '12:00', type: 'normal', sleepinessRate: 0 }] });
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
  const res = await scheduleSet.execute('c1', { action: 'add', scope: 'global', entries: [{ title: 'New', weekday: 2, start: '11:00', end: '12:00', type: 'normal', sleepinessRate: 0 }] });
  assert.equal(res.details.ok, true);
  assert.doesNotMatch(res.content[0].text, /openclaw\.json/);
});

// --- Duplicate explicit event ids are rejected and reported to the caller ---

test('eventSet add rejects a duplicate explicit id', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  const initial = defaultAgentState('main', cfg);
  initial.randomEvents = [{ id: 'dup', name: 'Old', text: 'old', cron: '0 9 * * *', probability: 0.5, cooldownDays: 1, durationMinutes: 60, exclusiveGroup: '' }];
  await store.set('main', initial);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {} }, CTX);
  const eventSet = tools.find((t) => t.name === 'psyche_event_set');
  const res = await eventSet.execute('c1', { action: 'add', entries: [{ id: 'dup', name: 'New', text: 'new', cron: '0 10 * * *' }] });
  // eventSet reports per-entry problems in the summary; details.ok stays true on partial failure.
  assert.match(res.content[0].text, /already exists/);
  assert.match(res.content[0].text, /update/);
  assert.doesNotMatch(res.content[0].text, /Added 1 event\(s\)/);
  // The original event survives unchanged.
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
  await tools.find((t) => t.name === 'psyche_config_set').execute('c1', { scope: 'agent', patch: { timezone: 'UTC' } });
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
  await tools.find((t) => t.name === 'psyche_schedule_set').execute('c3', { action: 'add', scope: 'agent', entries: [{ title: 'T', start: '10:00', end: '11:00', type: 'work', sleepinessRate: 0 }] });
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

test('configSet rejects invalid numeric/timezone values instead of silently clamping', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {}, setSchedule: () => {} }, CTX);
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const cases = [
    { patch: { refreshMinutes: -5 }, field: 'refreshMinutes' },
    { patch: { refreshMinutes: 999 }, field: 'refreshMinutes' },
    { patch: { timezone: 'Mars/Test' }, field: 'timezone' },
    { patch: { sleepiness: 140 }, field: 'sleepiness' },
    { patch: { initialSleepiness: 'x' }, field: 'initialSleepiness' },
  ];
  for (const item of cases) {
    const res = await configSet.execute('c1', { scope: 'agent', patch: item.patch });
    assert.equal(res.details.ok, false, item.field + ': should be rejected');
    assert.ok(res.content[0].text.includes('Invalid ' + item.field));
  }
  const nested = [
    { patch: { sleepinessCfg: { drainPerReplyChar: -5 } }, field: 'sleepinessCfg.drainPerReplyChar' },
    { patch: { sleepinessCfg: { drainPerReplyChar: 999 } }, field: 'sleepinessCfg.drainPerReplyChar' },
    { patch: { sleepinessCfg: { voiceDrainPerChar: -1 } }, field: 'sleepinessCfg.voiceDrainPerChar' },
    { patch: { sleepinessCfg: { voiceDrainPerChar: 2 } }, field: 'sleepinessCfg.voiceDrainPerChar' },
    { patch: { sleepinessCfg: { stickerDrainPerItem: 99 } }, field: 'sleepinessCfg.stickerDrainPerItem' },
    { patch: { sleepinessCfg: { mediaDrainPerItem: -2 } }, field: 'sleepinessCfg.mediaDrainPerItem' },
    { patch: { emotions: { categories: [{ id: 'joy', halfLifeHours: -100 }] } }, field: 'halfLifeHours' },
    { patch: { emotions: { categories: [{ id: 'joy', halfLifeHours: 99999 }] } }, field: 'halfLifeHours' },
    { patch: { emotions: { categories: [{ id: 'calm', halfLifeHours: 5 }] } }, field: 'halfLifeHours' },
    { patch: { randomEventsEnabled: 'yes' }, field: 'randomEventsEnabled' },
    { patch: { voiceOutput: 'true' }, field: 'voiceOutput' },
    { patch: { stickersOutput: 1 }, field: 'stickersOutput' },
    { patch: { sleepiness: null }, field: 'sleepiness' },
    { patch: { sleepiness: true }, field: 'sleepiness' },
    { patch: { sleepiness: [] }, field: 'sleepiness' },
    { patch: { refreshMinutes: '5' }, field: 'refreshMinutes' },
    { patch: { refreshMinutes: true }, field: 'refreshMinutes' },
    { patch: { randomEvents: 'not-an-array' }, field: 'randomEvents' },
    { patch: { emotions: { categories: [{ id: 'love', halfLifeHours: 5 }] } }, field: 'emotions.categories[].id' },
    { patch: { emotions: { categories: [{ id: 'joy', halfLifeHours: 2 }, { id: 'joy', halfLifeHours: 3 }] } }, field: 'emotions.categories[].id' },
    { patch: { emotions: { categories: [42] } }, field: 'emotions.categories[]' },
  ];
  for (const item of nested) {
    const res = await configSet.execute('c1', { scope: 'agent', patch: item.patch });
    assert.equal(res.details.ok, false, item.field + ': should be rejected, got ' + res.content[0].text);
    assert.ok(res.content[0].text.includes('Invalid '), item.field + ': should name the invalid field');
  }
  const ok = await configSet.execute('c1', { scope: 'agent', patch: {
    refreshMinutes: 15, sleepiness: 42, sleepinessCfg: {
      drainPerReplyChar: 0.02, voiceDrainPerChar: 0.03,
      stickerDrainPerItem: 0.02, mediaDrainPerItem: 0.4,
    },
    emotions: { categories: [{ id: 'joy', halfLifeHours: 2.5 }] },
    voiceOutput: true, stickersOutput: false, randomEventsEnabled: false,
  } });
  assert.equal(ok.details.ok, true, 'valid values across all fields still apply');
});

test('configSet randomEvents validates each entry strictly instead of silently repairing (T-②③)', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store, mem } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {}, setSchedule: () => {} }, CTX);
  const configSet = tools.find((t) => t.name === 'psyche_config_set');
  const initialCount = resolveAgentState(mem.get('agent:main'), cfg).randomEvents.length;
  const bad = [
    { events: [{ name: 'X', text: 'x', cron: 'not a cron' }], frag: 'Invalid cron syntax' },
    { events: [{ name: 'X', cron: '0 9 * * *' }], frag: 'Missing event text' },
    { events: [{ name: 'X', text: 'x', cron: '0 9 * * *', emotionDelta: { love: 0.5 } }], frag: 'Unknown emotionDelta key' },
    { events: [{ name: 'X', text: 'x', cron: '0 9 * * *', probability: 2 }], frag: 'probability must be a number in 0..1' },
    { events: [{ name: 'X', text: 'x', cron: '0 9 * * *', durationMinutes: -5 }], frag: 'durationMinutes must be a number in 1..1440' },
    { events: [{ name: 'X', text: 'x', cron: '0 9 * * *', cooldownDays: 99 }], frag: 'cooldownDays must be a number in 0..30' },
    { events: [{ name: 'X', text: 'x', cron: '0 9 * * *', sleepinessDelta: 999 }], frag: 'sleepinessDelta must be a number in -100..100' },
    { events: [{ name: 'X', text: 'x', cron: '0 9 * * *', emotionDelta: { joy: 0.2, sadness: 0.2, anger: 0.2, fear: 0.2 } }], frag: 'at most 3 emotions' },
    { events: [{ name: 'X', text: 'x', cron: '0 9 * * *', emotionDelta: { joy: 5 } }], frag: 'emotionDelta.joy must be in -1..1' },
    { events: [{ id: 'same', name: 'X', text: 'x', cron: '0 9 * * *' }, { id: 'same', name: 'Y', text: 'y', cron: '0 10 * * *' }], frag: 'duplicate id' },
  ];
  for (const item of bad) {
    const res = await configSet.execute('c1', { scope: 'agent', patch: { randomEvents: item.events } });
    assert.equal(res.details.ok, false, 'malformed event array must be rejected: ' + JSON.stringify(item.events));
    assert.ok(res.content[0].text.includes(item.frag), 'error should mention ' + item.frag + ', got: ' + res.content[0].text);
  }
  // A bad cron must not be silently turned into every-minute "* * * * *" and stored.
  const stored = resolveAgentState(mem.get('agent:main'), cfg).randomEvents;
  assert.equal(stored.length, initialCount, 'rejected writes leave events untouched');

  // Valid full array writes clean, normalized events (ids assigned, defaults filled).
  const good = await configSet.execute('c1', { scope: 'agent', patch: { randomEvents: [
    { name: 'Morning', text: 'a new day', cron: '0 9 * * *', probability: 0.4 },
  ] } });
  assert.equal(good.details.ok, true, 'valid event array applies: ' + good.content[0].text);
  const events = resolveAgentState(mem.get('agent:main'), cfg).randomEvents;
  assert.equal(events.length, 1);
  assert.ok(events[0].id, 'sanitized event has an id');
  assert.equal(events[0].cron, '0 9 * * *');
});

test('scheduleSet add reports the new id; scheduleQuery shows ids for editing', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], timezone: 'Asia/Shanghai' });
  const { store } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {}, setSchedule: () => {} }, CTX);
  const scheduleSet = tools.find((t) => t.name === 'psyche_schedule_set');
  const scheduleQuery = tools.find((t) => t.name === 'psyche_schedule_query');
  const add = await scheduleSet.execute('c1', {
    action: 'add', entries: [{ title: 'Gym', weekday: 2, start: '07:00', end: '08:00', sleepinessRate: -0.5 }],
  });
  assert.equal(add.details.ok, true);
  const idMatch = /ids: ([0-9a-f-]{36})/.exec(add.content[0].text);
  assert.ok(idMatch, 'add should report the generated id');
  const id = idMatch[1];

  const query = await scheduleQuery.execute('c2', { range: 'all' });
  assert.ok(query.content[0].text.includes('(id ' + id + ')'), 'query should show the id');

  const upd = await scheduleSet.execute('c3', { action: 'update', entries: [{ id, title: 'Gym2' }] });
  assert.equal(upd.details.ok, true, 'update with only id + one field should work');
  const rm = await scheduleSet.execute('c4', { action: 'remove', entries: [{ id }] });
  assert.equal(rm.details.ok, true, 'remove with only id should work');
});

test('psyche_feel deltas schema caps at 3 properties', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  const tools = createTools({ store, getConfig: () => cfg, setConfig: () => {}, setSchedule: () => {} }, CTX);
  const feel = tools.find((t) => t.name === 'psyche_feel');
  assert.equal(feel.parameters.properties.deltas.maxProperties, 3);
  assert.equal(feel.parameters.properties.deltas.additionalProperties, false);
});
