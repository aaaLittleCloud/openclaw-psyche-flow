import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { resolveConfig, type ResolvedConfig } from "./src/config.js";
import { AgentStateStore } from "./src/state-store.js";
import { TemplateStore, templateFromConfig, type TemplateState } from "./src/template.js";
import { defaultAgentState, resolveAgentState } from "./src/state.js";
import { renderInjection } from "./src/injection.js";
import { authorizeInjection, type AgentContextLike } from "./src/whitelist.js";
import { advanceAgentState } from "./src/advance.js";
import { advanceSleepiness, drainForReply } from "./src/energy.js";
import { scheduleEmotionUpdate } from "./src/emotion-update.js";
import { createTools } from "./src/tools.js";
import type { AgentState } from "./src/types.js";

/** Best-effort extraction of plain text from an arbitrary message. */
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

/** Pull the final user/assistant text from agent_end's messages (used for sleepiness drain and emotion update). */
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

/** Idempotent dedup for agent_end: a given runId is handled only once (channel-backed paths may re-dispatch). */
const seenRuns = new Set<string>();

export default definePluginEntry({
  id: "psyche-flow",
  name: "PsycheFlow",
  description:
    "Living inner state for OpenClaw agents: an emotion distribution, sleepiness, a classified schedule and cron random events.",
  register(api) {
    try {
      // 1. Runtime config (read-only api.pluginConfig snapshot + persisted template overlay).
      const pluginRaw = api.pluginConfig ?? {};
      let config: ResolvedConfig = resolveConfig(pluginRaw);

      // 2. Agent state store (openKeyedStoreV2, key = agent:<agentId>).
      const backend = api.runtime.state.openKeyedStoreV2<AgentState>({
        namespace: "psyche-flow",
        maxEntries: 64,
      });
      const store = new AgentStateStore(backend, () => config);

      // 2b. Template persistence (separate namespace, key = config:template); overlaid onto config after async load.
      const templateBackend = api.runtime.state.openKeyedStoreV2<TemplateState>({
        namespace: "psyche-flow-template",
        maxEntries: 8,
      });
      const templateStore = new TemplateStore(templateBackend);
      // Overlay the template onto config once its async load completes; both hooks await it first to avoid
      // using an un-overlaid config on the first round.
      const templateReady: Promise<void> = (async () => {
        const persisted = await templateStore.load();
        if (persisted) {
          config = resolveConfig({ ...pluginRaw, ...persisted });
        }
      })();

      // 3. before_prompt_build: inject the dynamic state block (fail-closed).
      api.on("before_prompt_build", async (_event, ctx) => {
        await templateReady;
        const agentCtx: AgentContextLike = {
          agentId: ctx.agentId,
          sessionKey: ctx.sessionKey,
          sessionId: ctx.sessionId,
          inputProvenance: ctx.inputProvenance as AgentContextLike["inputProvenance"],
        };
        const decision = authorizeInjection(agentCtx, config);
        if (!decision.allowed || !decision.agentId) return;

        const now = Date.now();
        // Sync cache read; on a first-round miss fall back to the default state (with the current config template;
        // agent_end will backfill asynchronously and it takes effect from the next round).
        const base = store.peek(decision.agentId) ?? defaultAgentState(decision.agentId, config);
        // Injection switch (mirrors the original injectionEnabled gate; currently always true, kept defensively).
        if (base.injectionEnabled === false) return;

        // Full advance: emotion decay + sleepiness advance + activity emotion drift + random-event rolls + effect expiry.
        const merged = [...config.scheduleItems, ...base.scheduleItems];
        const next = advanceAgentState(base, config, merged, now);
        // State advanced; persist asynchronously (best-effort, does not block injection).
        void store.set(decision.agentId, next);

        // Append only: returning `systemPrompt` would REPLACE the host's system prompt and drop
        // workspace files (e.g. AGENTS.md). The behavioral instruction already lives inside the
        // dynamic block (renderInjection's instructionText), so appendContext is the only field needed.
        const dynamic = renderInjection(next, merged, now, config);
        return { appendContext: dynamic };
      });

      // 4. agent_end: sleepiness drain + fire-and-forget emotion auto-update (idempotent per runId).
      api.on("agent_end", async (event, ctx) => {
        await templateReady;

        // Idempotent dedup: a given runId's agent_end is handled only once (channel-backed paths may re-dispatch).
        const runId = event.runId ?? ctx.runId;
        if (runId) {
          if (seenRuns.has(runId)) return;
          seenRuns.add(runId);
          // Bounded fallback: keep the Set from growing unbounded in extreme scenarios.
          if (seenRuns.size > 256) {
            for (const k of [...seenRuns.keys()].slice(0, 128)) seenRuns.delete(k);
          }
        }

        const agentCtx: AgentContextLike = {
          agentId: ctx.agentId,
          sessionKey: ctx.sessionKey,
          sessionId: ctx.sessionId,
          inputProvenance: ctx.inputProvenance as AgentContextLike["inputProvenance"],
        };
        const decision = authorizeInjection(agentCtx, config);
        if (!decision.allowed || !decision.agentId) return;

        const { userText, assistantText } = extractExchange(event.messages);
        try {
          const now = Date.now();
          const key = decision.agentId as string;

          if (assistantText !== "") {
            // Serialize the read-modify-write for a given agent to avoid clobbering the emotion auto-update.
            await store.withAgentLock(key, async () => {
              const s = await store.get(key);
              // First advance sleepiness to the current moment by schedule type, then drain by reply length
              // (mirrors the original agent_end).
              const resolved = resolveAgentState(s, config);
              const merged = [...config.scheduleItems, ...s.scheduleItems];
              const advE = advanceSleepiness(s, resolved.sleepinessCfg, merged, now, resolved.timezone, resolved.scheduleTypes);
              s.sleepiness = advE.sleepiness;
              s.sleepinessAt = advE.sleepinessAt;
              s.sleepiness = drainForReply(s, resolved.sleepinessCfg, [...assistantText].length);
              s.sleepinessAt = now;
              await store.set(key, s);
            });
          }
          // Emotion update only feeds ≤400 chars of the final exchange (plan §3.2); sleepiness drain still uses the
          // full reply length (the drain above).
          const userClip = [...userText].slice(0, 400).join("");
          const assistantClip = [...assistantText].slice(0, 400).join("");
          const exchange = userClip === "" ? assistantClip : `${userClip}\n${assistantClip}`;
          // Failed rounds skip the emotion update (the sleepiness drain already ran against the actual reply text);
          // only successful, non-empty rounds trigger inference.
          if (event.success === false) return;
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
      });

      // 5. Seven model tools (factory form: identity comes from the host's trusted toolContext, never from model params).
      const deps = {
        store,
        getConfig: () => config,
        setConfig: (next: ResolvedConfig) => {
          config = next;
          void templateStore.save(templateFromConfig(next));
        },
      };
      api.registerTool(
        ((toolContext: AgentContextLike) => createTools(deps, toolContext)) as never,
        { optional: false },
      );
    } catch (error) {
      console.warn("psyche-flow: registration failed; plugin stays dormant", error);
    }
  },
});
