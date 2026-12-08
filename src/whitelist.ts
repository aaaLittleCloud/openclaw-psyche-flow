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
  sessionId?: string;
  inputProvenance?: { kind?: string };
}

export interface InjectionDecision {
  allowed: boolean;
  reason: string;
  agentId?: string;
}

/** Strict agentId resolution: explicit agentId → sessionKey (strip after ':' when agent:xxx); undefined if neither (no default fallback). */
function resolveAgentIdStrict(ctx: AgentContextLike): string | undefined {
  if (ctx.agentId && ctx.agentId.trim() !== '') return ctx.agentId.trim();
  const sk = ctx.sessionKey;
  if (typeof sk === 'string' && sk.includes(':')) {
    const id = sk.slice(sk.indexOf(':') + 1).trim();
    if (id !== '') return id;
  }
  return undefined;
}

/** agentId resolution: explicit agentId → sessionKey (strip agent:xxx) → default. */
export function resolveAgentId(ctx: AgentContextLike, config: ResolvedConfig): string | undefined {
  return resolveAgentIdStrict(ctx) ?? config.defaultAgentId;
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
    return { allowed: false, reason: `non-external provenance: ${provenance}` };
  }
  const agentId = resolveAgentId(ctx, config);
  if (!agentId) return { allowed: false, reason: 'missing agentId' };
  if (!config.allSessions && !config.whitelist.includes(agentId)) {
    return { allowed: false, reason: `agent ${agentId} not in whitelist` };
  }
  return { allowed: true, reason: 'ok', agentId };
}

/**
 * Tool gate (fail-closed): a real agentId must be resolvable from trusted context (no default
 * fallback), and it must be whitelisted (or allSessions).
 */
export function authorizeTool(ctx: AgentContextLike, config: ResolvedConfig): InjectionDecision {
  const agentId = resolveAgentIdStrict(ctx);
  if (!agentId) return { allowed: false, reason: 'missing agentId' };
  if (!config.allSessions && !config.whitelist.includes(agentId)) {
    return { allowed: false, reason: `agent ${agentId} not in whitelist` };
  }
  return { allowed: true, reason: 'ok', agentId };
}
