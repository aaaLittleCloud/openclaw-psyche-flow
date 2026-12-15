import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authorizeInjection, authorizeTool } from '../src/whitelist.ts';
import { resolveConfig } from '../src/config.ts';

const CFG = resolveConfig({ whitelist: ['main'] });

test('authorizeTool: agent: prefix parsed correctly (agent:main / agent:main:thread:42 → main)', () => {
  const a = authorizeTool({ sessionKey: 'agent:main' }, CFG);
  assert.equal(a.allowed, true);
  assert.equal(a.agentId, 'main');
  const b = authorizeTool({ sessionKey: 'agent:main:thread:42' }, CFG);
  assert.equal(b.allowed, true);
  assert.equal(b.agentId, 'main', 'session-level key should take the first segment after agent: as the id, not the whole main:thread:42');
});

test('authorizeTool: non agent: prefix fails closed, does not misrelease as main', () => {
  const r = authorizeTool({ sessionKey: 'discord:main' }, CFG);
  assert.equal(r.allowed, false, 'discord:main should not be mis-parsed as main and allowed');
  const r2 = authorizeTool({ sessionKey: 'slack:main' }, CFG);
  assert.equal(r2.allowed, false);
  const r3 = authorizeTool({ sessionKey: 'agent:' }, CFG);
  assert.equal(r3.allowed, false, 'empty content after agent: should be rejected');
});

test('authorizeTool: explicit agentId wins over sessionKey', () => {
  const r = authorizeTool({ agentId: 'main', sessionKey: 'discord:other' }, CFG);
  assert.equal(r.allowed, true);
  assert.equal(r.agentId, 'main');
});

test('authorizeInjection: missing/untrusted prefix/non-whitelisted all rejected, whitelist allowed, non-external provenance always rejected', () => {
  assert.equal(authorizeInjection({ agentId: 'main' }, CFG).allowed, true);
  assert.equal(authorizeInjection({ agentId: 'other' }, CFG).allowed, false);
  assert.equal(authorizeInjection({}, CFG).allowed, false, 'missing identity should be rejected (no fallback agentId)');
  assert.equal(authorizeInjection({ sessionKey: 'discord:main' }, CFG).allowed, false, 'discord:main should not pass injection auth as main');
  assert.equal(authorizeInjection({ agentId: 'main', inputProvenance: { kind: 'tool' } }, CFG).allowed, false);
});
