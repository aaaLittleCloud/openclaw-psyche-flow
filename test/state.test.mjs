import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultAgentState, sanitizeAgentState, hasRun, markRun, resetCore,
  MAX_RECENT_RUNS,
} from '../src/state.ts';
import { resolveConfig } from '../src/config.ts';
import { EMOTION_IDS } from '../src/model/emotions.ts';

test('defaultAgentState: v2 shape, neutral core, empty bookkeeping', () => {
  const s = defaultAgentState('agent-x', resolveConfig({ initialSleepiness: 15 }));
  assert.equal(s.version, 2);
  assert.equal(s.agentId, 'agent-x');
  assert.equal(s.core.S, 15);
  assert.equal(s.core.irritation, 0);
  assert.deepEqual(s.recentRuns, []);
  assert.deepEqual(s.overrides, {});
  for (const id of EMOTION_IDS) assert.ok(Number.isFinite(s.core.logits[id]));
});

test('sanitizeAgentState drops records without a core object', () => {
  const legacyShape = { version: 1, agentId: 'old', emotions: { joy: 1 }, sleepiness: 50, updatedAt: 1000 };
  const s = sanitizeAgentState(legacyShape);
  assert.equal(s.version, 2);
  assert.equal(s.core.S, 0, 'uncore state is not carried over');
  assert.equal(s.agentId, 'old');
});

test('sanitizeAgentState clamps and never mutates', () => {
  const raw = { version: 2, agentId: 'a', core: { S: -50, irritation: 999, logits: {}, updatedAt: NaN } };
  const s = sanitizeAgentState(raw);
  assert.equal(s.core.S, 0);
  assert.equal(s.core.irritation, 100);
  assert.ok(Number.isFinite(s.core.updatedAt));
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
  s.core.irritation = 40;
  const emo = resetCore(s, cfg, true);
  assert.equal(emo.core.S, 80, 'emotion-only keeps S');
  assert.equal(emo.core.irritation, 40);
  const all = resetCore(s, cfg, false);
  assert.equal(all.core.S, 0);
  assert.equal(all.core.irritation, 0);
});
