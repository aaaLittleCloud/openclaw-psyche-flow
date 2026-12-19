import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultAgentState, sanitizeAgentState, hasRun, markRun, resetCore,
  MAX_RECENT_RUNS,
} from '../src/state.ts';
import { resolveConfig } from '../src/config.ts';
import { EMOTION_IDS } from '../src/core/index.ts';

test('defaultAgentState: v4 shape, neutral core, empty bridge', () => {
  const s = defaultAgentState('agent-x', resolveConfig({ initialSleepiness: 15 }));
  assert.equal(s.version, 4);
  assert.equal(s.agentId, 'agent-x');
  assert.equal(s.core.S, 15);
  assert.equal(s.core.friction, 0);
  assert.equal(s.core.drift, 0);
  assert.deepEqual(s.bridge, {
    version: 3, phaseOffset: 0, habituation: {}, relations: {}, activePartnerId: null, cueAt: {},
  });
  assert.deepEqual(s.recentRuns, []);
  assert.deepEqual(s.overrides, {});
  for (const id of EMOTION_IDS) {
    assert.ok(Number.isFinite(s.core.logits[id]));
    assert.equal(s.core.slow[id], 0);
  }
});

test('sanitizeAgentState drops records without a core object', () => {
  const legacyShape = { version: 1, agentId: 'old', emotions: { joy: 1 }, sleepiness: 50, updatedAt: 1000 };
  const s = sanitizeAgentState(legacyShape);
  assert.equal(s.version, 4);
  assert.equal(s.core.S, 0, 'uncore state is not carried over');
  assert.equal(s.agentId, 'old');
});

test('sanitizeAgentState migrates a v2/v3 core into the v4 CoreState', () => {
  const raw = { version: 3, agentId: 'a', bridge: { phaseOffset: 0.5 }, core: { S: 30, irritation: 5, friction: 5, logits: { joy: 1.2 }, sleepinessAt: 123 } };
  const s = sanitizeAgentState(raw);
  assert.equal(s.version, 4);
  assert.equal(s.core.S, 30);
  assert.equal(s.core.friction, 5, 'friction carried over');
  assert.equal(s.core.logits.joy, 1.2, 'existing logits preserved');
  assert.equal(s.core.sleepAt, 123, 'sleepinessAt migrated to sleepAt');
  assert.equal(s.bridge.phaseOffset, 0.5, 'bridge runtime preserved');
  for (const id of EMOTION_IDS) assert.equal(s.core.slow[id], 0, 'slow phase initializes to zero');
});

test('sanitizeAgentState clamps and never mutates', () => {
  const raw = { version: 3, agentId: 'a', core: { S: -50, friction: 999, logits: {}, affectAt: NaN } };
  const s = sanitizeAgentState(raw);
  assert.equal(s.core.S, 0);
  assert.equal(s.core.friction, 100);
  assert.ok(Number.isFinite(s.core.affectAt));
});

test('run dedup: hasRun / markRun are bounded and do not mutate', () => {
  let s = defaultAgentState('a');
  assert.equal(hasRun(s, 'run-1'), false);
  s = markRun(s, 'run-1');
  assert.equal(hasRun(s, 'run-1'), true);
  assert.equal(hasRun(s, 'run-2'), false);
  for (let i = 0; i < MAX_RECENT_RUNS + 20; i++) s = markRun(s, `r${i}`);
  assert.ok(s.recentRuns.length <= MAX_RECENT_RUNS);
});

test('resetCore resets emotion or full dynamic state', () => {
  const cfg = resolveConfig({});
  const s = defaultAgentState('a', cfg);
  s.core.S = 80;
  s.core.friction = 40;
  const emo = resetCore(s, cfg, true);
  assert.equal(emo.core.S, 80, 'emotion-only keeps S');
  assert.equal(emo.core.friction, 40);
  const all = resetCore(s, cfg, false);
  assert.equal(all.core.S, 0);
  assert.equal(all.core.friction, 0);
});
