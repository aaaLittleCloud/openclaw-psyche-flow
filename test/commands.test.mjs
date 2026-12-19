import test from 'node:test';
import assert from 'node:assert/strict';
import { createPsycheCommand } from '../src/commands.ts';
import { AgentStateStore } from '../src/state-store.ts';
import { resolveConfig } from '../src/config.ts';
import { defaultAgentState } from '../src/state.ts';
import { logit, EMOTION_IDS } from '../src/core/index.ts';

// Mutate the core logit directly for a reset test (no old model helpers).
const applyJoy = (logits) => ({ ...logits, joy: logit(0.9) });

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
  const config = resolveConfig({ whitelist: ['main'], timezone: 'UTC', ...over });
  const store = new AgentStateStore(backend);
  const command = createPsycheCommand({ store, getConfig: () => config });
  return { command, store, backend, config };
}

const invoke = (f, args = '', ctx = { agentId: 'main' }) => f.command.handler({ agentId: 'main', args, ...ctx });

test('command metadata and whitelist gate', async () => {
  const f = fixture();
  assert.equal(f.command.name, 'psyche');
  assert.equal(f.command.acceptsArgs, true);
  const denied = await invoke(f, '', { agentId: 'bob' });
  assert.match(denied.text, /whitelist/i);
});

test('/psyche status shows the 1.0 three-axis state', async () => {
  const f = fixture();
  const text = (await invoke(f)).text;
  assert.match(text, /PsycheFlow status:/);
  assert.match(text, /mood:/);
  assert.match(text, /sleepiness:.*two-process|S \d/);
  assert.match(text, /friction:/);
  assert.match(text, /Details: \/psyche verbose/);
});

test('a neutral agent reads calm, not three spurious 13% entries', async () => {
  const f = fixture();
  const status = (await invoke(f)).text;
  assert.match(status, /mood: calm\b/);
  assert.equal(status.includes('13%'), false);
});

test('/psyche mood shows all eight emotions with percentages', async () => {
  const f = fixture();
  const text = (await invoke(f, 'mood')).text;
  assert.match(text, /Mood \(current\):/);
  for (const id of ['joy', 'trust', 'fear', 'surprise', 'sadness', 'disgust', 'anger', 'anticipation']) {
    assert.match(text, new RegExp(id));
  }
  assert.match(text, /Sleepiness:/);
  assert.match(text, /Friction:/);
});

test('/psyche verbose shows logits and two-process sleepiness', async () => {
  const f = fixture();
  const text = (await invoke(f, 'verbose')).text;
  assert.match(text, /detailed state/);
  assert.match(text, /Emotions \(independent intensity/);
  assert.match(text, /Sleepiness \(two-process\):/);
  assert.match(text, /homeostatic S/);
  assert.match(text, /Friction:/);
  assert.match(text, /Config \(resolved\):/);
});

test('/psyche schedule renders the merged schedule', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const f = fixture({ scheduleItems: [{ title: 'Rest', start: '22:00', end: '23:00', date: today, sleepinessRate: -0.5 }] });
  const text = (await invoke(f, 'schedule')).text;
  assert.match(text, /Rest/);
});

test('/psyche help and unknown arguments', async () => {
  const f = fixture();
  assert.match((await invoke(f, 'help')).text, /\/psyche verbose/);
  assert.match((await invoke(f, 'bogus')).text, /Unknown argument: bogus/);
});

test('/psyche mood reset clears the dynamic core', async () => {
  const f = fixture();
  const st = await f.store.get('main');
  st.core.logits = applyJoy(st.core.logits);
  st.core.S = 90;
  await f.store.set('main', st);
  const text = (await invoke(f, 'mood reset')).text;
  assert.match(text, /reset to template defaults/i);
  const after = await f.store.get('main');
  assert.equal(after.core.S, 0);
  assert.notDeepEqual(after.core.logits, st.core.logits);
});

test('reading a command snapshot does not persist state', async () => {
  const f = fixture();
  await invoke(f, 'verbose');
  assert.equal(f.backend.data.size, 0);
});
