import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { resolveConfig, type ResolvedConfig } from "./src/config.js";
import { AgentStateStore } from "./src/state-store.js";
import {
  TemplateStore, ScheduleStore, templateFromConfig, scheduleFromConfig,
  TEMPLATE_FIELD_KEYS, type TemplateState, type ScheduleState,
} from "./src/template.js";
import { resolveAgentState } from "./src/state.js";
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

/**
 * Pull all user/assistant text from agent_end's messages (used for sleepiness drain and emotion update).
 * Every message of each role is CONCATENATED (newline-joined), not overwritten — so a multi-turn run
 * keeps the whole exchange instead of only the last message of each role.
 */
function extractExchange(messages: unknown): { userText: string; assistantText: string } {
  const userParts: string[] = [];
  const assistantParts: string[] = [];
  const list = Array.isArray(messages) ? messages : [];
  for (const m of list) {
    if (!m || typeof m !== "object") continue;
    const o = m as Record<string, unknown>;
    const role = typeof o.role === "string" ? o.role : "";
    const text = textOf(o.content);
    if (text === "") continue;
    if (role === "user") userParts.push(text);
    else if (role === "assistant") assistantParts.push(text);
  }
  return { userText: userParts.join("\n"), assistantText: assistantParts.join("\n") };
}

/** Graceful-shutdown flush budget (ms): wider than the per-write timeout so flushAll can also await
 *  an in-flight register that already timed out its own write but is still settling. */
const SHUTDOWN_FLUSH_MS = 8000;

export default definePluginEntry({
  id: "psyche-flow",
  name: "PsycheFlow",
  description:
    "Living inner state for OpenClaw agents: an emotion distribution, sleepiness, a daily schedule and cron random events.",
  register(api) {
    try {
      // During "cli-metadata" registration the host intentionally isolates the runtime (it is scanning
      // plugin CLI metadata). We contribute no CLI commands, so return before touching api.runtime —
      // otherwise this registration throws and the plugin stays dormant (the "runtime is intentionally
      // unavailable during cli-metadata registration" log line).
      if (api.registrationMode === "cli-metadata") return;

      // Per-registration dedup for agent_end: a given runId is handled only once (channel-backed paths
      // may re-dispatch). Scoped to this registration so a re-register starts with a clean window.
      const seenRuns = new Set<string>();

      // 1. Runtime config (read-only api.pluginConfig snapshot + persisted template overlay).
      const pluginRaw = api.pluginConfig ?? {};
      let config: ResolvedConfig = resolveConfig(pluginRaw);
      // Fields the admin explicitly set in openclaw.json: these override tool-written values on every
      // config resolution (the persisted template/schedule only fills fields the admin did not set), so
      // a tool edit to one of them is silently discarded after a restart. Surface them so the tool can
      // warn the user the field is "locked". scheduleItems lives in its own store rather than the
      // template, but has the same admin-wins semantics and needs the same warning.
      const lockedTemplateFields = new Set<string>([
        ...TEMPLATE_FIELD_KEYS.filter((f) => f in pluginRaw),
        ...('scheduleItems' in pluginRaw ? ['scheduleItems'] : []),
      ]);

      // 2. Agent state store (openKeyedStoreV2, key = agent:<agentId>).
      const backend = api.runtime.state.openKeyedStoreV2<AgentState>({
        namespace: "psyche-flow",
        maxEntries: 64,
      });
      const store = new AgentStateStore(backend, () => config);
      // Graceful shutdown: set() is fire-and-forget, so without this the very last state write before
      // the host tears the runtime down (quit/reload/session replacement) could be lost. flushAll()
      // gives the in-flight drain loops a bounded chance to settle their pending writes. The callback
      // MUST return the Promise (not fire-and-forget it) — the host awaits the disposer and would
      // otherwise proceed with shutdown before the flush settles.
      api.lifecycle?.onDispose?.(() => store.flushAll(SHUTDOWN_FLUSH_MS));

      // 2b. Template persistence (separate namespace, key = config:template); overlaid onto config after async load.
      const templateBackend = api.runtime.state.openKeyedStoreV2<TemplateState>({
        namespace: "psyche-flow-template",
        maxEntries: 8,
      });
      const templateStore = new TemplateStore(templateBackend);
      // The global master schedule is persisted separately from the template, so scheduleSet
      // scope=global never rewrites the whole template.
      const scheduleBackend = api.runtime.state.openKeyedStoreV2<ScheduleState>({
        namespace: "psyche-flow-schedule",
        maxEntries: 8,
      });
      const scheduleStore = new ScheduleStore(scheduleBackend);
      // Overlay the persisted template + schedule onto config once their async load completes; both hooks
      // await it first to avoid using an un-overlaid config on the first round. The load is lazy — it only
      // starts on the first hook invocation (a live agent runtime), so short-lived host runs (CLI discovery
      // / metadata scans) never start an async read against a runtime that is about to exit.
      let templateReady: Promise<void> | null = null;
      const ensureTemplateReady = (): Promise<void> => {
        if (!templateReady) {
          templateReady = (async () => {
            const persisted = await templateStore.load();
            const persistedSchedule = await scheduleStore.load();
            // Explicit admin config (openclaw.json) wins over the persisted template/schedule: the user can
            // always override tool-edited values, and persisted values only fill fields the admin did not set.
            const merged: Record<string, unknown> = { ...persisted, ...pluginRaw };
            if (!('scheduleItems' in merged) && persistedSchedule) {
              merged.scheduleItems = persistedSchedule.items;
            }
            config = resolveConfig(merged);
          })();
        }
        return templateReady;
      };

      // 3. before_prompt_build: inject the dynamic state block (fail-closed).
      api.on("before_prompt_build", async (_event, ctx) => {
        await ensureTemplateReady();
        const agentCtx: AgentContextLike = {
          agentId: ctx.agentId,
          sessionKey: ctx.sessionKey,
          inputProvenance: ctx.inputProvenance as AgentContextLike["inputProvenance"],
        };
        const decision = authorizeInjection(agentCtx, config);
        if (!decision.allowed || !decision.agentId) return;

        const now = Date.now();
        const key = decision.agentId;
        // Serialize the read-advance-write through the per-agent lock (the same lock agent_end uses), so the
        // injected advance cannot interleave with agent_end's read-modify-write and lose updates. Rendering
        // uses the locked result, keeping the shown state exactly equal to the persisted state.
        const next = await store.withAgentLock(key, async () => {
          const base = await store.get(key);
          const advanced = advanceAgentState(base, config, now);
          await store.set(key, advanced);
          return advanced;
        });

        // Append only: returning `systemPrompt` would REPLACE the host's system prompt and drop
        // workspace files (e.g. AGENTS.md). The behavioral instruction already lives inside the
        // dynamic block (renderInjection's instructionText), so appendContext is the only field needed.
        const dynamic = renderInjection(next, [...config.scheduleItems, ...next.scheduleItems], now, config);
        return { appendContext: dynamic };
      });

      // 4. agent_end: sleepiness drain + buffered/awaited emotion auto-update (idempotent per runId).
      api.on("agent_end", async (event, ctx) => {
        await ensureTemplateReady();

        // Idempotent dedup: a given runId's agent_end is handled only once (channel-backed paths may re-dispatch).
        const runId = event.runId ?? ctx.runId;
        if (runId) {
          if (seenRuns.has(runId)) return;
          seenRuns.add(runId);
          // Bounded fallback: evict the single oldest runId (FIFO) so the set never grows unbounded and
          // the dedup window stays a stable ~256 most-recent runs instead of dropping a whole 128 batch.
          if (seenRuns.size > 256) {
            const oldest = seenRuns.values().next().value;
            if (oldest !== undefined) seenRuns.delete(oldest);
          }
        }

        const agentCtx: AgentContextLike = {
          agentId: ctx.agentId,
          sessionKey: ctx.sessionKey,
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
              // First advance sleepiness to the current moment by the model-defined rate, then drain by
              // reply length (mirrors the original agent_end).
              const resolved = resolveAgentState(s, config);
              const advE = advanceSleepiness(s, now);
              s.sleepiness = advE.sleepiness;
              s.sleepinessAt = advE.sleepinessAt;
              s.sleepiness = drainForReply(s, resolved.sleepinessCfg, [...assistantText].length);
              // Anchor after the drain; never regress below the advance result on a system-clock rollback.
              s.sleepinessAt = Math.max(now, advE.sleepinessAt);
              await store.set(key, s);
            });
          }
          // Failed rounds skip the emotion update (the sleepiness drain already ran against the actual reply text);
          // only successful, non-empty rounds buffer an exchange for inference.
          if (event.success === false) return;
          // Clip each role to ≤1000 characters per exchange; the full reply length still feeds the drain above.
          const userClip = [...userText].slice(0, 1000).join("");
          const assistantClip = [...assistantText].slice(0, 1000).join("");
          const exchange = userClip === "" ? assistantClip : `${userClip}\n${assistantClip}`;
          if (exchange !== "") {
            // Buffer this successful exchange; scheduleEmotionUpdate drains the whole debounce window (or fires
            // early once enough turns accumulate via minTurns). Serialized with the other writes for this agent.
            // Skipped entirely when the emotion auto-update is disabled (no point buffering a buffer that never drains).
            await store.withAgentLock(key, async () => {
              const s = await store.get(key);
              if (resolveAgentState(s, config).emotionUpdate.updateEnabled !== true) return;
              if (!Array.isArray(s.pendingExchange)) s.pendingExchange = [];
              s.pendingExchange.push({ at: now, text: exchange });
              if (s.pendingExchange.length > 50) s.pendingExchange = s.pendingExchange.slice(-50);
              await store.set(key, s);
            });
          }
          // Awaited (not fire-and-forget): subagent.complete is request-scoped and is rejected once the
          // agent_end hook returns and the host closes its async work scope. The 8s timeout keeps it bounded.
          await scheduleEmotionUpdate(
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
        setSchedule: (items: ResolvedConfig['scheduleItems']) => {
          config = { ...config, scheduleItems: items };
          void scheduleStore.save(scheduleFromConfig(config));
        },
        getLockedTemplateFields: () => lockedTemplateFields,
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
