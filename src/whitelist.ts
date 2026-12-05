/**
 * openclaw-psyche-flow — 身份解析与白名单门控（fail-closed）。
 *
 * 仅白名单 Agent（或 allSessions=true）注入并暴露工具；取不到 agentId/sessionKey、
 * 非外部用户来源（inputProvenance.kind ≠ external_user）均拒绝。
 */
import type { ResolvedConfig } from './config.js';

/** 与 PluginHookAgentContext 相容的最小上下文。 */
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
  sessionKey?: string;
}

/** 解析 agentId：显式 agentId → sessionKey（形如 agent:xxx 时截取）→ 默认。 */
export function resolveAgentId(ctx: AgentContextLike, config: ResolvedConfig): string | undefined {
  if (ctx.agentId && ctx.agentId.trim() !== '') return ctx.agentId.trim();
  const sk = ctx.sessionKey;
  if (typeof sk === 'string' && sk.includes(':')) {
    const first = sk.slice(0, sk.indexOf(':'));
    if (first.trim() !== '') return first.trim();
  }
  return config.defaultAgentId;
}

/** 解析会话标识（键给 openKeyedStoreV2 用）：优先 sessionKey，其次 sessionId，最后 agentId。 */
export function resolveSessionKey(ctx: AgentContextLike, config: ResolvedConfig): string {
  if (ctx.sessionKey && ctx.sessionKey.trim() !== '') return ctx.sessionKey.trim();
  if (ctx.sessionId && ctx.sessionId.trim() !== '') return ctx.sessionId.trim();
  return resolveAgentId(ctx, config) ?? config.defaultAgentId;
}

/**
 * 注入/落盘门控（before_prompt_build / agent_end 用）：
 * 1) 非外部用户来源默认拒绝（subagent/工具/内部系统回合不注入）；
 * 2) 白名单：allSessions=true 或 agentId ∈ whitelist；
 * 3) 任一身份字段缺失 → 拒绝。
 */
export function authorizeInjection(ctx: AgentContextLike, config: ResolvedConfig): InjectionDecision {
  const provenance = ctx.inputProvenance?.kind;
  if (provenance !== undefined && provenance !== 'external_user') {
    return { allowed: false, reason: `non-external provenance: ${provenance}` };
  }
  const agentId = resolveAgentId(ctx, config);
  if (!agentId) return { allowed: false, reason: 'missing agentId/sessionKey' };
  if (!config.allSessions && !config.whitelist.includes(agentId)) {
    return { allowed: false, reason: `agent ${agentId} not in whitelist` };
  }
  return {
    allowed: true,
    reason: 'ok',
    agentId,
    sessionKey: resolveSessionKey(ctx, config),
  };
}

/** 工具门控：白名单（或 allSessions）内才允许调用。 */
export function authorizeTool(ctx: AgentContextLike, config: ResolvedConfig): InjectionDecision {
  const agentId = resolveAgentId(ctx, config);
  if (!agentId) return { allowed: false, reason: 'missing agentId' };
  if (!config.allSessions && !config.whitelist.includes(agentId)) {
    return { allowed: false, reason: `agent ${agentId} not in whitelist` };
  }
  return { allowed: true, reason: 'ok', agentId, sessionKey: resolveSessionKey(ctx, config) };
}
