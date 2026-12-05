import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { resolveConfig, type ResolvedConfig } from "./src/config.js";
import { SessionStateStore } from "./src/state-store.js";
import { defaultSessionState } from "./src/state.js";
import { renderInjection } from "./src/injection.js";
import { authorizeInjection, type AgentContextLike } from "./src/whitelist.js";
import { advanceSessionState } from "./src/advance.js";
import { advanceSleepiness, drainForReply } from "./src/energy.js";
import { scheduleEmotionUpdate } from "./src/emotion-update.js";
import { createTools, type AnyTool } from "./src/tools.js";
import type { SessionState } from "./src/types.js";

/** 从任意消息里尽力提取纯文本。 */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(textOf).join("");
  if (content && typeof content === "object") {
    const o = content as Record<string, unknown>;
    if (typeof o.text === "string") return o.text;
    if (Array.isArray(o.content)) return textOf(o.content);
  }
  return "";
}

/** 从 agent_end 的 messages 里取最终用户/助手文本（用于困倦消耗与情绪更新）。 */
function extractExchange(messages: unknown): { userText: string; assistantText: string } {
  let userText = "";
  let assistantText = "";
  const list = Array.isArray(messages) ? messages : [];
  for (const m of list) {
    if (!m || typeof m !== "object") continue;
    const o = m as Record<string, unknown>;
    const role = typeof o.role === "string" ? o.role : "";
    const text = textOf(o.content);
    if (role === "user") userText = text;
    else if (role === "assistant") assistantText = text;
  }
  return { userText, assistantText };
}

/** 以毫秒级最小粒度做节流（agent_end 内防重入写盘）。 */
const lastFlush = new Map<string, number>();

export default definePluginEntry({
  id: "psyche-flow",
  name: "PsycheFlow",
  description:
    "Living inner state for OpenClaw agents: an emotion distribution, sleepiness, a classified schedule and cron random events.",
  register(api) {
    try {
      // 1. 运行时配置（来自 api.pluginConfig，只读快照 + 工具可写内存态）
      const initialConfig = resolveConfig(api.pluginConfig ?? {});
      let config: ResolvedConfig = initialConfig;

      // 2. 会话态存储（openKeyedStoreV2，键 = session:<sessionKey>）
      const backend = api.runtime.state.openKeyedStoreV2<SessionState>({
        namespace: "psyche-flow",
        maxEntries: 64,
      });
      const store = new SessionStateStore(backend);

      // 3. before_prompt_build：注入动态状态块（fail-closed）
      api.on("before_prompt_build", (_event, ctx) => {
        const agentCtx: AgentContextLike = {
          agentId: ctx.agentId,
          sessionKey: ctx.sessionKey,
          sessionId: ctx.sessionId,
          inputProvenance: ctx.inputProvenance as AgentContextLike["inputProvenance"],
        };
        const decision = authorizeInjection(agentCtx, config);
        if (!decision.allowed || !decision.sessionKey) return;

        const now = Date.now();
        // 同步读缓存；首轮未命中回退默认态（agent_end 会异步回填，下轮起生效）。
        const base = store.peek(decision.sessionKey) ?? defaultSessionState(decision.sessionKey);
        // 注入开关（对齐原版 injectionEnabled 门控，当前恒 true，防御性保留）。
        if (base.injectionEnabled === false) return;

        // 完整推进：情绪衰减 + 困倦推进 + 活动情绪漂移 + 随机事件掷骰 + 效果过期。
        const merged = [...config.scheduleItems, ...base.scheduleItems];
        const next = advanceSessionState(base, config, merged, now, config.timezone);
        // 状态已推进，异步落盘（best-effort，不阻塞注入）。
        void store.set(decision.sessionKey, next);

        const dynamic = renderInjection(next, config, merged, now, config.timezone);
        return {
          systemPrompt:
            "请自然地体现当前内在状态，不要复述数值，不要提及“系统状态”。",
          appendContext: dynamic,
        };
      });

      // 4. agent_end：困倦消耗 + fire-and-forget 情绪自动更新
      api.on("agent_end", (event, ctx) => {
        const agentCtx: AgentContextLike = {
          agentId: ctx.agentId,
          sessionKey: ctx.sessionKey,
          sessionId: ctx.sessionId,
          inputProvenance: ctx.inputProvenance as AgentContextLike["inputProvenance"],
        };
        const decision = authorizeInjection(agentCtx, config);
        if (!decision.allowed || !decision.sessionKey) return;

        const { userText, assistantText } = extractExchange(event.messages);
        void (async () => {
          try {
            const now = Date.now();
            const key = decision.sessionKey as string;
            const last = lastFlush.get(key) ?? 0;
            if (now - last < 500) return;
            lastFlush.set(key, now);

            const state = await store.get(key);
            if (assistantText !== "") {
              // 先按日程类型推进困倦到当前时刻，再按回复字数消耗（对齐原版 agent_end）。
              const merged = [...config.scheduleItems, ...state.scheduleItems];
              const advE = advanceSleepiness(
                state,
                state.sleepinessCfg,
                merged,
                now,
                config.timezone,
                config.scheduleTypes,
              );
              state.sleepiness = advE.sleepiness;
              state.sleepinessAt = advE.sleepinessAt;
              state.sleepiness = drainForReply(
                state,
                state.sleepinessCfg,
                [...assistantText].length,
              );
              state.sleepinessAt = now;
              await store.set(key, state);
            }
            const exchange = userText === "" ? assistantText : `${userText}\n${assistantText}`;
            scheduleEmotionUpdate(
              store,
              () => config,
              (params) =>
                api.runtime.subagent.complete({
                  agentId: params.agentId,
                  message: params.message,
                  extraSystemPrompt: params.extraSystemPrompt,
                  timeoutMs: params.timeoutMs,
                  signal: params.signal,
                }),
              key,
              exchange,
            );
          } catch (error) {
            console.warn("psyche-flow: agent_end handling failed", error);
          }
        })();
      });

      // 5. 六个模型工具
      const tools: AnyTool[] = createTools({
        store,
        getConfig: () => config,
        setConfig: (next) => {
          config = next;
        },
      });
      for (const tool of tools) {
        api.registerTool(tool as never, { optional: false });
      }
    } catch (error) {
      console.warn("psyche-flow: registration failed; plugin stays dormant", error);
    }
  },
});
