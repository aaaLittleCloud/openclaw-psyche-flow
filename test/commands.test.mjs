import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPsycheCommand } from '../src/commands.ts';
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
const makeCmd = (store, cfg) => createPsycheCommand({ store, getConfig: () => cfg });

test('/psyche default: concise status, no help block', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const cmd = makeCmd(store, cfg);
  assert.equal(cmd.name, 'psyche');
  assert.equal(cmd.acceptsArgs, true);
  const res = await cmd.handler(CTX);
  assert.match(res.text, /PsycheFlow status:/);
  assert.match(res.text, /agent: main/);
  assert.match(res.text, /whitelist: main/);
  assert.match(res.text, /mood:/);
  assert.match(res.text, /sleepiness:/);
  assert.match(res.text, /Details: \/psyche verbose/);
  assert.doesNotMatch(res.text, /mood reset  reset/);
});

test('/psyche status: activity is the current entry, schedule shows the next distinct one', async () => {
  const realNow = Date.now;
  Date.now = () => Date.UTC(2026, 11, 18, 10, 10); // Friday, inside Work
  try {
    const cfg = resolveConfig({
      whitelist: ['main'], timezone: 'UTC',
      scheduleItems: [
        { id: 'work', title: 'Work', start: '09:00', end: '17:00', weekday: 5, sleepinessRate: 0.1 },
        { id: 'dinner', title: 'Dinner', start: '18:30', end: '19:30', weekday: 5, sleepinessRate: -0.1 },
      ],
    });
    const { store } = makeStore(cfg);
    await store.set('main', defaultAgentState('main', cfg));
    const res = await makeCmd(store, cfg).handler(CTX);
    assert.match(res.text, /  sleepiness: 0\.00\/100\n  activity: "Work" 09:00-17:00/);
    assert.match(res.text, /  schedule: 2 global \+ 0 agent · events: on \(3\) · next: "Dinner" 18:30-19:30/);
    assert.doesNotMatch(res.text, /sleepiness: [\d.]+\/100 · activity/, 'sleepiness and activity no longer share a line');
  } finally {
    Date.now = realNow;
  }
});

test('/psyche help: full command list including verbose', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  const cmd = makeCmd(store, cfg);
  const res = await cmd.handler({ ...CTX, args: 'help' });
  assert.match(res.text, /\/psyche verbose/);
  assert.match(res.text, /\/psyche mood/);
  assert.match(res.text, /\/psyche schedule/);
});

test('/psyche status aliases the default', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const cmd = makeCmd(store, cfg);
  const res = await cmd.handler({ ...CTX, args: 'status' });
  assert.match(res.text, /PsycheFlow status:/);
});

test('/psyche verbose: detailed state with internal doubles, sources, effects, config', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.emotions = { calm: 0.3, joy: 0.4, sadness: 0.1, anger: 0.05, fear: 0.05, disgust: 0.04, surprise: 0.04, contempt: 0.02 };
  s.sleepiness = 42.5;
  await store.set('main', s);
  const cmd = makeCmd(store, cfg);
  const res = await cmd.handler({ ...CTX, args: 'verbose' });
  assert.match(res.text, /PsycheFlow — detailed state/);
  assert.match(res.text, /Emotions \(internal double → display\):/);
  for (const id of ['joy', 'sadness', 'anger', 'calm', 'fear', 'disgust', 'surprise', 'contempt']) {
    assert.match(res.text, new RegExp(`\\b${id}\\b`), `shows ${id}`);
  }
  assert.match(res.text, /internal \d+\.\d{6}/);
  assert.match(res.text, /display\s+\d{1,3}%/);
  assert.doesNotMatch(res.text, /display\s+\d+\.\d+%/, 'display percent is an integer');
  assert.match(res.text, /internal sum: \d+\.\d{6}/);
  assert.match(res.text, /Sleepiness:/);
  assert.match(res.text, /reply drain:/);
  assert.match(res.text, /rate:/);
  assert.match(res.text, /Active effects \(0\):/);
  assert.match(res.text, /Events: on \(3\)/);
  assert.match(res.text, /Config \(resolved\):/);
  assert.match(res.text, /half-lives:/);
  assert.match(res.text, /agent overrides: none/);
  assert.match(res.text, /Schedule:/);
});

test('/psyche verbose: schedule is indented and does not repeat the current entry', async () => {
  const realNow = Date.now;
  Date.now = () => Date.UTC(2026, 11, 18, 10, 10);
  try {
    const cfg = resolveConfig({
      whitelist: ['main'], timezone: 'UTC',
      scheduleItems: [
        { id: 'work', title: 'Work', start: '09:00', end: '17:00', weekday: 5, sleepinessRate: 0.1 },
        { id: 'dinner', title: 'Dinner', start: '18:30', end: '19:30', weekday: 5, sleepinessRate: -0.1 },
      ],
    });
    const { store } = makeStore(cfg);
    await store.set('main', defaultAgentState('main', cfg));
    const res = await makeCmd(store, cfg).handler({ ...CTX, args: 'verbose' });
    assert.match(res.text, /Activity:\n  now: "Work" 09:00-17:00/);
    assert.match(res.text, /Schedule: 2 global \+ 0 agent\n  \[Today\]\n  - "Work" 09:00-17:00\n  - "Dinner" 18:30-19:30/);
    assert.doesNotMatch(res.text, /In progress:/, 'current entry is shown once, under Activity');
  } finally {
    Date.now = realNow;
  }
});

test('/psyche verbose: read-only — no event roll, no state write', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], randomEventsEnabled: true });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.updatedAt = Date.now() - 3600_000;
  s.sleepiness = 10;
  await store.set('main', s);
  const before = JSON.stringify(mem.get('agent:main'));
  const cmd = makeCmd(store, cfg);
  await cmd.handler({ ...CTX, args: 'verbose' });
  const after = JSON.stringify(mem.get('agent:main'));
  assert.equal(after, before, 'verbose view does not mutate persisted state');
});

test('/psyche mood: shows all 8 emotions as integer percents + sleepiness', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.emotions = { calm: 0.3, joy: 0.4, sadness: 0.1, anger: 0.05, fear: 0.05, disgust: 0.04, surprise: 0.04, contempt: 0.02 };
  s.sleepiness = 42.5;
  await store.set('main', s);
  const cmd = makeCmd(store, cfg);
  const res = await cmd.handler({ ...CTX, args: 'mood' });
  assert.match(res.text, /Mood \(current\):/);
  for (const id of ['joy', 'sadness', 'anger', 'calm', 'fear', 'disgust', 'surprise', 'contempt']) {
    assert.match(res.text, new RegExp(`\\b${id}\\b`), `shows ${id}`);
  }
  assert.match(res.text, /\b\d{1,3}%/);
  assert.doesNotMatch(res.text, /\d+\.\d+%/, 'emotion percents are integers, no redundant .00');
  assert.match(res.text, /Sleepiness: [\d.]+ \/ 100/);
});

test('/psyche mood: read-only — no event roll, no state write', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], randomEventsEnabled: true });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.updatedAt = Date.now() - 3600_000;
  s.sleepiness = 10;
  await store.set('main', s);
  const before = JSON.stringify(mem.get('agent:main'));
  const cmd = makeCmd(store, cfg);
  await cmd.handler({ ...CTX, args: 'mood' });
  const after = JSON.stringify(mem.get('agent:main'));
  assert.equal(after, before, 'mood view does not mutate persisted state');
});

test('/psyche mood reset: restores template defaults', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], initialSleepiness: 0 });
  const { store, mem } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.emotions = { calm: 0, joy: 1, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  s.sleepiness = 80;
  await store.set('main', s);
  const cmd = makeCmd(store, cfg);
  const res = await cmd.handler({ ...CTX, args: 'mood reset' });
  assert.match(res.text, /reset to template defaults/);
  const st = mem.get('agent:main');
  assert.equal(st.emotions.calm, 1, 'emotions back to fully calm');
  assert.equal(st.sleepiness, 0, 'sleepiness back to initial');
});

test('/psyche schedule: shows today', async () => {
  const cfg = resolveConfig({ whitelist: ['main'], timezone: 'UTC' });
  const { store } = makeStore(cfg);
  const s = defaultAgentState('main', cfg);
  s.scheduleItems = [{ id: 'x', title: 'Standup', weekday: 1, start: '09:00', end: '09:30', note: '' }];
  await store.set('main', s);
  const cmd = makeCmd(store, cfg);
  const res = await cmd.handler({ ...CTX, args: 'schedule' });
  assert.ok(typeof res.text === 'string');
  assert.ok(res.text.length > 0);
});

test('/psyche unknown argument: help', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const cmd = makeCmd(store, cfg);
  const res = await cmd.handler({ ...CTX, args: 'bogus' });
  assert.match(res.text, /Unknown argument/);
  assert.match(res.text, /\/psyche mood/);
});

test('/psyche non-whitelisted agent: rejected, nothing read', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  await store.set('main', defaultAgentState('main', cfg));
  const cmd = makeCmd(store, cfg);
  const res = await cmd.handler({ agentId: 'intruder', sessionKey: 'agent:intruder' });
  assert.match(res.text, /not on the psyche-flow whitelist/);
});

test('/psyche missing agent id: rejected', async () => {
  const cfg = resolveConfig({ whitelist: ['main'] });
  const { store } = makeStore(cfg);
  const cmd = makeCmd(store, cfg);
  const res = await cmd.handler({});
  assert.match(res.text, /not on the psyche-flow whitelist/);
});
