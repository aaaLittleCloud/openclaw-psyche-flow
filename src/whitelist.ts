/**
 * openclaw-psyche-flow — identity resolution and whitelist gating (fail-closed).
 *
 * Only whitelisted agents (or allSessions=true) get the injection and tools; a missing
 * agentId or a non-external-user provenance (inputProvenance.kind ≠ external_user) is rejected.
 */
import type { ResolvedConfig } from './config.js';

/** Minimal context compatible with PluginHookAgentContext. */
export interface AgentContextLike {
  agentId?: string;
  sessionKey?: string;
  inputProvenance?: { kind?: string };
}

export interface InjectionDecision {
  allowed: boolean;
  agentId?: string;
}

/**
 * Strict agentId resolution (fail-closed): explicit agentId → sessionKey; undefined if neither (no
 * default fallback). Only the host's own `agent:` prefix is trusted — any other prefix (e.g. a
 * channel-provided key like `discord:main`) is rejected rather than mis-parsed as an agentId. For
 * `agent:<id>` the whole remainder is the id; for a session-scoped key like `agent:main:thread:42`
 * the id is the first segment (`main`).
 */
function resolveAgentIdStrict(ctx: AgentContextLike): string | undefined {
  if (ctx.agentId && ctx.agentId.trim() !== '') return ctx.agentId.trim();
  const sk = ctx.sessionKey;
  if (typeof sk === 'string' && sk.startsWith('agent:')) {
    const id = sk.slice('agent:'.length).split(':')[0].trim();
    if (id !== '') return id;
  }
  return undefined;
}

/**
 * Injection/persistence gate (used by before_prompt_build / agent_end):
 * 1) non-external-user provenance is rejected by default (subagent/tool/internal turns are not injected);
 * 2) whitelist: allSessions=true or agentId ∈ whitelist;
 * 3) missing agentId → rejected.
 */
export function authorizeInjection(ctx: AgentContextLike, config: ResolvedConfig): InjectionDecision {
  const provenance = ctx.inputProvenance?.kind;
  if (provenance !== undefined && provenance !== 'external_user') {
    return { allowed: false };
  }
  const agentId = resolveAgentIdStrict(ctx);
  if (!agentId) return { allowed: false };
  if (!config.allSessions && !config.whitelist.includes(agentId)) {
    return { allowed: false };
  }
  return { allowed: true, agentId };
}

/**
 * Tool gate (fail-closed): a real agentId must be resolvable from trusted context (no default
 * fallback), and it must be whitelisted (or allSessions).
 */
export function authorizeTool(ctx: AgentContextLike, config: ResolvedConfig): InjectionDecision {
  const agentId = resolveAgentIdStrict(ctx);
  if (!agentId) return { allowed: false };
  if (!config.allSessions && !config.whitelist.includes(agentId)) {
    return { allowed: false };
  }
  return { allowed: true, agentId };
}
