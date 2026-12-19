import test from 'node:test';
import assert from 'node:assert/strict';
import {
  gateRelations, applyNegativeBuffer, sanitizeRelations, sanitizePartnerId,
  expressionFor, effectiveCloseness, modelForLabel, upsertRelation,
  emptyBridgeRuntime, sanitizeBridgeRuntime, adapt, advance,
  SUPPORT_BUFFER_MAX, ANXIETY_THREAT_GAIN,
} from '../src/bridge/index.ts';
import { coreConfigFor, initialState } from '../src/core/index.ts';

const cfg = coreConfigFor('balanced');
const partner = (over = {}) => ({
  partnerId: 'a', label: 'friend', model: 'equality',
  orientation: { anxiety: 0, avoidance: 0 }, closeness: 0,
  interactions: 0, createdAt: 0, lastContactAt: 0, ...over,
});

/* ------------------------------------------------ structure: Fiske + ECR */

test('friendly label maps to a Fiske relational model; unknown defaults to equality', () => {
  assert.equal(modelForLabel('romantic'), 'communal');
  assert.equal(modelForLabel('family'), 'communal');
  assert.equal(modelForLabel('friend'), 'equality');
  assert.equal(modelForLabel('colleague'), 'equality');
  assert.equal(modelForLabel('boss'), 'authority');
  assert.equal(modelForLabel('stranger'), 'market');
  assert.equal(modelForLabel('something else'), 'equality');
});

test('partnerId is sanitized: prototype keys and empty strings are rejected', () => {
  assert.equal(sanitizePartnerId('__proto__'), '');
  assert.equal(sanitizePartnerId('constructor'), '');
  assert.equal(sanitizePartnerId('  '), '');
  assert.equal(sanitizePartnerId(' alice '), 'alice');
});

test('define replaces only supplied fields; ECR dimensions are per partner', () => {
  const first = gateRelations([
    { op: 'define', partnerId: 'a', label: 'friend', anxiety: 0.2 },
  ], {}, null, 0);
  assert.equal(first.relations.a.model, 'equality');
  assert.equal(first.relations.a.orientation.anxiety, 0.2);
  assert.equal(first.relations.a.orientation.avoidance, 0);

  const second = gateRelations([
    { op: 'define', partnerId: 'a', anxiety: 0.8 },
    { op: 'define', partnerId: 'b', label: 'romantic', avoidance: 0.4 },
  ], first.relations, 'a', 0);
  assert.equal(second.relations.a.orientation.anxiety, 0.8);
  assert.equal(second.relations.a.label, 'friend', 'unsupplied label preserved');
  assert.equal(second.relations.b.model, 'communal');
  assert.equal(second.relations.b.orientation.anxiety, 0, 'orientations are relationship-specific');
  assert.equal(second.activePartnerId, 'b', 'last defined partner becomes active');
});

test('relation state clamps malformed numbers and drops prototype keys on read', () => {
  const raw = JSON.parse('{"__proto__":{"partnerId":"evil"},"a":{"partnerId":"a","closeness":9,"orientation":{"anxiety":-3,"avoidance":4}}}');
  const rel = sanitizeRelations(raw, 0);
  assert.equal(Object.hasOwn(rel, '__proto__'), false);
  assert.equal(rel.a.closeness, 1);
  assert.equal(rel.a.orientation.anxiety, 0);
  assert.equal(rel.a.orientation.avoidance, 1);
});

/* ------------------------------------------------ pathway 4: two support effects */

test('functional support is an INTERACTION: it changes nothing without a negative pulse', () => {
  const g = gateRelations([
    { op: 'event', partnerId: 'a', eventType: 'support', intensity: 1 },
  ], { a: partner({ closeness: 1 }) }, null, 0);
  assert.equal(Object.keys(g.deltas).length, 0, 'support never injects a mood lift');
  assert.ok(Math.abs(g.negativeKeep - (1 - SUPPORT_BUFFER_MAX)) < 1e-9);

  const buffered = applyNegativeBuffer({ sadness: 0.8, fear: 0.4, joy: 0.6, trust: 0.3 }, g.negativeKeep);
  assert.ok(buffered.sadness < 0.8);
  assert.ok(buffered.fear < 0.4);
  assert.equal(buffered.joy, 0.6, 'positive affect is untouched');
  assert.equal(buffered.trust, 0.3, 'positive affect is untouched');
});

test('structural support is a MAIN EFFECT: small trust impulse, independent of stress', () => {
  const g = gateRelations([
    { op: 'event', partnerId: 'a', eventType: 'presence', intensity: 1 },
  ], { a: partner() }, null, 0);
  assert.ok(g.deltas.trust > 0);
  assert.equal(g.negativeKeep, 1, 'presence does not buffer');
});

test('adapter applies support buffering to SELF-REPORTED sadness in the same turn', () => {
  const rt = emptyBridgeRuntime();
  rt.relations = { a: partner({ closeness: 1 }) };
  rt.activePartnerId = 'a';
  const ctx = { now: 0, localHour: 12 };
  const bare = adapt([{ kind: 'affectDelta', at: 0, deltas: { sadness: 0.8 }, source: 'self' }], rt, ctx);
  const supported = adapt([
    { kind: 'affectDelta', at: 0, deltas: { sadness: 0.8 }, source: 'self' },
    { kind: 'relationEvent', partnerId: 'a', type: 'support', intensity: 1 },
  ], rt, ctx);
  const sadOf = (r) => r.events.find((e) => e.kind === 'affectSet').deltas.sadness;
  assert.ok(sadOf(supported) < sadOf(bare), 'same-turn support buffers the reported stress');
  assert.ok(Math.abs(sadOf(supported) / sadOf(bare) - (1 - SUPPORT_BUFFER_MAX)) < 1e-9);
});

/* ------------------------------------------------ pathway 5: threat x anxiety */

test('rejection produces negative affect with an ECR-anxiety gain', () => {
  const low = gateRelations([
    { op: 'event', partnerId: 'a', eventType: 'rejection', intensity: 1 },
  ], { a: partner({ orientation: { anxiety: 0, avoidance: 0 } }) }, null, 0);
  const high = gateRelations([
    { op: 'event', partnerId: 'a', eventType: 'rejection', intensity: 1 },
  ], { a: partner({ orientation: { anxiety: 1, avoidance: 0 } }) }, null, 0);
  assert.ok(low.deltas.sadness > 0 && low.deltas.fear > 0);
  assert.ok(Math.abs(high.deltas.sadness / low.deltas.sadness - (1 + ANXIETY_THREAT_GAIN)) < 1e-9);
});

/* ------------------------------------------------ pathway 3: reciprocity grows closeness */

test('reciprocal disclosure accumulates closeness; conflict reduces it', () => {
  let rel = { a: partner() };
  for (let i = 0; i < 6; i += 1) {
    rel = gateRelations([{ op: 'event', partnerId: 'a', eventType: 'disclosure' }], rel, null, i).relations;
  }
  assert.ok(rel.a.closeness > 0.5);
  assert.equal(rel.a.interactions, 6);
  const after = gateRelations([
    { op: 'event', partnerId: 'a', eventType: 'conflict' },
  ], rel, null, 7);
  assert.ok(after.relations.a.closeness < rel.a.closeness);
  assert.ok(after.deltas.sadness > 0);
});

/* ------------------------------------------------ pathway 2/6: expression layer only */

test('avoidance changes EXPRESSION only: suppression rises, no core event appears', () => {
  const r = adapt([{
    kind: 'relationDefine', partnerId: 'a', label: 'romantic', avoidance: 0.9,
  }], emptyBridgeRuntime(), { now: 0, localHour: 12 });
  assert.equal(r.events.length, 0, 'defining a relationship is not a core impulse');
  assert.ok(r.relation.suppression > 0.85);
  assert.equal(r.relation.disclosure, 'surface');
  assert.equal(r.relation.inclusive, false, 'avoidance blocks inclusive framing at high value');
});

test('close communal bonds unlock inclusive language and intimate disclosure', () => {
  const state = partner({
    label: 'partner', model: 'communal', closeness: 1,
    orientation: { anxiety: 0, avoidance: 0 },
  });
  const out = expressionFor(state);
  assert.equal(out.style, 'warm');
  assert.equal(out.disclosure, 'intimate');
  assert.equal(out.inclusive, true);
  assert.equal(effectiveCloseness(state), 1);
});

test('remove forgets the partner and clears the active selection', () => {
  const r = gateRelations([{ op: 'remove', partnerId: 'a' }], { a: partner() }, 'a', 0);
  assert.equal(r.relations.a, undefined);
  assert.equal(r.activePartnerId, null);
  assert.equal(r.expression, null);
});

test('without relational input the legacy event stream is unchanged', () => {
  const rt = emptyBridgeRuntime();
  const r = adapt([
    { kind: 'affectDelta', at: 0, deltas: { joy: 0.7 }, source: 'self' },
    { kind: 'dose', at: 0, sleep: 5, friction: 2 },
    { kind: 'zeitgeber', at: 0, type: 'light', intensity: 1 },
    { kind: 'sleepState', at: 0, mode: 'asleep' },
  ], rt, { now: 0, localHour: 12 });
  assert.equal(r.relation, null);
  assert.deepEqual(r.runtime.relations, {});
  assert.equal(r.runtime.activePartnerId, null);
  assert.ok(r.events.some((e) => e.kind === 'affectSet'));
  assert.ok(r.events.some((e) => e.kind === 'sleepDose'));
  assert.ok(r.events.some((e) => e.kind === 'frictionDose'));
  assert.ok(r.events.some((e) => e.kind === 'sleepTarget'));
});

/* ------------------------------------------------ migration + facade */

test('v1 bridge runtime migrates to v3 with empty relational and cue state', () => {
  const s = sanitizeBridgeRuntime({ version: 1, phaseOffset: 2, habituation: { joy: { at: 1, count: 2 } } });
  assert.equal(s.version, 3);
  assert.deepEqual(s.relations, {});
  assert.equal(s.activePartnerId, null);
  assert.deepEqual(s.cueAt, {});
  assert.ok(s.habituation.joy);
});

test('facade freezes a relational expression without touching core math', () => {
  const rt = emptyBridgeRuntime();
  const inputs = [
    { kind: 'relationDefine', partnerId: 'a', label: 'friend', avoidance: 0.6 },
    { kind: 'relationEvent', partnerId: 'a', type: 'affection', intensity: 1 },
  ];
  const out = advance({
    core: initialState(cfg, 0),
    runtime: rt, config: cfg, inputs, now: 0, localHour: 12,
  });
  assert.ok(out.output.relation);
  assert.equal(out.output.relation.partnerId, 'a');
  assert.ok(Object.isFrozen(out.output));
  assert.equal(out.runtime.relations.a.interactions, 1);
  assert.ok(out.output.core.intensities.joy > 0);
});
