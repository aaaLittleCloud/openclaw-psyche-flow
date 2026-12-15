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
import { createTools } from "./src/tools.js";
import type { AgentState } from "./src/types.js";

/** Host log surface exposed by the SDK (debug is optional in PluginLogger). */
interface LogSink {
  debug?: (message: string) => void;
  info?: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string) => void;
}

/** Wrap the host logger so logging can never break registration or a hook (the host may omit it). */
function makeLog(sink?: LogSink) {
  const emit = (level: keyof LogSink, message: string): void => {
    try {
      sink?.[level]?.call(sink, `psyche-flow: ${message}`);
    } catch {
      // Logging is best-effort; a broken host logger must not take down the plugin.
    }
  };
  return {
    debug: (message: string) => emit("debug", message),
    info: (message: string) => emit("info", message),
    warn: (message: string) => emit("warn", message),
    error: (message: string) => emit("error", message),
  };
}

/** Error to single-line text: the SDK logger takes one string, not console-style varargs. */
const errText = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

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
 * Pull all assistant text from agent_end's messages (used for sleepiness drain).
 * Every assistant message is CONCATENATED (newline-joined), not overwritten — so a multi-turn run
 * drains by the whole reply length instead of only the last message.
 */
function extractAssistantText(messages: unknown): string {
  const parts: string[] = [];
  const list = Array.isArray(messages) ? messages : [];
  for (const m of list) {
    if (!m || typeof m !== "object") continue;
    const o = m as Record<string, unknown>;
    if (o.role !== "assistant") continue;
    const text = textOf(o.content);
    if (text !== "") parts.push(text);
  }
  return parts.join("\n");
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
    const log = makeLog(api.logger);
    try {
      // During "cli-metadata" registration the host intentionally isolates the runtime (it is scanning
      // plugin CLI metadata). We contribute no CLI commands, so return before touching api.runtime —
      // otherwise this registration throws and the plugin stays dormant (the "runtime is intentionally
      // unavailable during cli-metadata registration" log line).
      if (api.registrationMode === "cli-metadata") {
        log.debug("registration skipped in cli-metadata mode");
        return;
      }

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
      const store = new AgentStateStore(backend, () => config, undefined, (message) => log.warn(message));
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
      const templateStore = new TemplateStore(templateBackend, 'config:template', (message) => log.warn(message));
      // The global master schedule is persisted separately from the template, so scheduleSet
      // scope=global never rewrites the whole template.
      const scheduleBackend = api.runtime.state.openKeyedStoreV2<ScheduleState>({
        namespace: "psyche-flow-schedule",
        maxEntries: 8,
      });
      const scheduleStore = new ScheduleStore(scheduleBackend, 'config:schedule', (message) => log.warn(message));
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
            log.info("persisted template and schedule loaded; config overlaid");
          })();
        }
        return templateReady;
      };

      // 3. before_prompt_build: inject the dynamic state block (fail-closed).
      api.on("before_prompt_build", async (_event, ctx) => {
        log.debug("before_prompt_build: stage entered");
        await ensureTemplateReady();
        const agentCtx: AgentContextLike = {
          agentId: ctx.agentId,
          sessionKey: ctx.sessionKey,
          inputProvenance: ctx.inputProvenance as AgentContextLike["inputProvenance"],
        };
        const decision = authorizeInjection(agentCtx, config);
        if (!decision.allowed || !decision.agentId) {
          log.warn(`before_prompt_build: injection not authorized for session ${ctx.sessionKey ?? "unknown"}`);
          return;
        }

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
        log.debug(`before_prompt_build: appended ${[...dynamic].length} chars for agent ${key}`);
        return { appendContext: dynamic };
      });

      // 4. agent_end: sleepiness drain by reply length (idempotent per runId). Emotion and sleepiness
      // rates are reported by the model through psyche_feel, which it calls in the same turn it replies.
      api.on("agent_end", async (event, ctx) => {
        log.debug("agent_end: stage entered");
        await ensureTemplateReady();

        // Idempotent dedup: a given runId's agent_end is handled only once (channel-backed paths may re-dispatch).
        const runId = event.runId ?? ctx.runId;
        if (runId) {
          if (seenRuns.has(runId)) {
            log.debug(`agent_end: duplicate run ${runId} skipped`);
            return;
          }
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
        if (!decision.allowed || !decision.agentId) {
          log.warn(`agent_end: injection not authorized for session ${ctx.sessionKey ?? "unknown"}`);
          return;
        }

        const assistantText = extractAssistantText(event.messages);
        if (assistantText === "") {
          log.debug("agent_end: no assistant text, skip drain");
          return;
        }
        try {
          const now = Date.now();
          const key = decision.agentId as string;
          await store.withAgentLock(key, async () => {
            const s = await store.get(key);
            const resolved = resolveAgentState(s, config);
            // Advance sleepiness to now by the reported rate, then drain by reply length.
            const advE = advanceSleepiness(s, now);
            s.sleepiness = advE.sleepiness;
            s.sleepinessAt = advE.sleepinessAt;
            s.sleepiness = drainForReply(s, resolved.sleepinessCfg, [...assistantText].length);
            // Anchor after the drain; never regress below the advance result on a system-clock rollback.
            s.sleepinessAt = Math.max(now, advE.sleepinessAt);
            await store.set(key, s);
          });
          log.info(`agent_end: sleepiness drained for agent ${decision.agentId}`);
        } catch (error) {
          log.warn(`agent_end handling failed: ${errText(error)}`);
        }
      });

      // 5. Model tools (factory form: identity comes from the host's trusted toolContext, never from model params).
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
      log.info("registration complete: stores opened, hooks and tools registered");
    } catch (error) {
      log.error(`registration failed; plugin stays dormant: ${errText(error)}`);
    }
  },
});
