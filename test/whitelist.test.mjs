import test from 'node:test';
import assert from 'node:assert/strict';
import { authorizeInjection, authorizeTool } from '../src/whitelist.ts';
import { resolveConfig } from '../src/config.ts';

const cfg = (over = {}) => resolveConfig({ whitelist: ['main', 'alice'], ...over });

test('injection: rejects non-external provenance', () => {
  const d = authorizeInjection({ agentId: 'main', inputProvenance: { kind: 'subagent' } }, cfg());
  assert.equal(d.allowed, false);
});

test('injection: undefined provenance is allowed (host may omit it)', () => {
  const d = authorizeInjection({ agentId: 'main' }, cfg());
  assert.equal(d.allowed, true);
  assert.equal(d.agentId, 'main');
});

test('injection: whitelist gating and missing agentId', () => {
  assert.equal(authorizeInjection({ agentId: 'bob' }, cfg()).allowed, false);
  assert.equal(authorizeInjection({ sessionKey: 'discord:main' }, cfg()).allowed, false, 'untrusted prefix rejected');
  assert.equal(authorizeInjection({}, cfg()).allowed, false);
});

test('injection: sessionKey agent: prefix resolves first segment', () => {
  const d = authorizeInjection({ sessionKey: 'agent:main:thread:42' }, cfg());
  assert.equal(d.allowed, true);
  assert.equal(d.agentId, 'main');
});

test('allSessions bypasses whitelist but still needs an agentId', () => {
  assert.equal(authorizeInjection({ agentId: 'bob' }, cfg({ allSessions: true })).allowed, true);
  assert.equal(authorizeInjection({}, cfg({ allSessions: true })).allowed, false);
});

test('tool gate ignores provenance but requires an agentId + whitelist', () => {
  assert.equal(authorizeTool({ agentId: 'main', inputProvenance: { kind: 'internal' } }, cfg()).allowed, true);
  assert.equal(authorizeTool({ agentId: 'bob' }, cfg()).allowed, false);
});
