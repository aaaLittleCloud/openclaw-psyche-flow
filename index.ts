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
import { drainForTurn, type TurnOutputCounts } from "./src/energy.js";
import { drainDisgustForTurn } from "./src/disgust.js";
import { createTools } from "./src/tools.js";
import { createPsycheCommand } from "./src/commands.js";
import type { AgentState } from "./src/types.js";
import { createLog } from "./src/log.js";

/** Error to single-line text: the SDK logger takes one string, not console-style varargs. */
const errText = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

/** Best-effort extraction of plain text from an arbitrary message content tree. */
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
 * Count sticker-sending tool calls. Search / upload helpers are not sends and are not billed.
 * Names cover the current host tool plus a future explicit send name.
 */
function countStickerCalls(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  let count = 0;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    if (p.type === "toolCall" && (p.name === "sticker" || p.name === "sticker-send")) count += 1;
  }
  return count;
}

/**
 * Pull per-medium output counts from agent_end's messages for fatigue billing.
 * Voice is billed by its spoken text, not also as typed text; stickers and other media are per item.
 * Other media come from the delivery metadata, excluding voice / sticker messages already counted.
 */
export function extractTurnOutputs(messages: unknown): TurnOutputCounts {
  const out: TurnOutputCounts = { textLength: 0, voiceChars: 0, stickerCount: 0, mediaCount: 0 };
  const list = Array.isArray(messages) ? messages : [];
  for (const m of list) {
    if (!m || typeof m !== "object") continue;
    const o = m as Record<string, unknown>;
    if (o.role !== "assistant") continue;

    const delivery = (o.openclawDelivery && typeof o.openclawDelivery === "object" && !Array.isArray(o.openclawDelivery))
      ? o.openclawDelivery as Record<string, unknown> : {};
    const tts = (delivery.tts && typeof delivery.tts === "object" && !Array.isArray(delivery.tts))
      ? delivery.tts as Record<string, unknown> : {};
    const ttsText = typeof tts.text === "string" ? tts.text : "";
    const spokenText = typeof o.spokenText === "string" ? o.spokenText : "";
    const isVoice = delivery.audioAsVoice === true || ttsText !== "" || spokenText !== "";

    if (isVoice) {
      out.voiceChars += [...(ttsText || spokenText || textOf(o.content))].length;
    } else {
      out.textLength += [...textOf(o.content)].length;
    }

    const stickers = countStickerCalls(o.content);
    out.stickerCount += stickers;
    const media = Array.isArray(delivery.mediaUrls) ? delivery.mediaUrls.length : 0;
    if (!isVoice && stickers === 0) out.mediaCount += media;
  }
  return out;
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
    const log = createLog(api.logger);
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
      const store = new AgentStateStore(backend, () => config, undefined, log);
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
      const templateStore = new TemplateStore(templateBackend, 'config:template', log);
      // The global master schedule is persisted separately from the template, so scheduleSet
      // scope=global never rewrites the whole template.
      const scheduleBackend = api.runtime.state.openKeyedStoreV2<ScheduleState>({
        namespace: "psyche-flow-schedule",
        maxEntries: 8,
      });
      const scheduleStore = new ScheduleStore(scheduleBackend, 'config:schedule', log);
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
        await ensureTemplateReady();
        const agentCtx: AgentContextLike = {
          agentId: ctx.agentId,
          sessionKey: ctx.sessionKey,
          inputProvenance: ctx.inputProvenance as AgentContextLike["inputProvenance"],
        };
        const decision = authorizeInjection(agentCtx, config);
        if (!decision.allowed || !decision.agentId) {
          // Fail-closed by design (unlisted agent or internal turn): reject silently, no log.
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
        // buildInjection fails closed (returns '') when the guard itself cannot fit the budget.
        if (dynamic === '') {
          log.error(`before_prompt_build: guard exceeds the ${config.injectionMode} injection budget for agent ${key}; injecting empty context`);
        } else {
          log.debug(`before_prompt_build: appended ${[...dynamic].length} chars for agent ${key}`);
        }
        return { appendContext: dynamic };
      });

      // 4. agent_end: per-medium output fatigue and disgust accrual (idempotent per runId). Voice text
      // is billed as voice, not also as typed text; stickers and other media are billed per item.
      // The same counts also accrue disgust via a saturating transfer out of calm. Instant mood
      // changes beyond that accrual are still reported through psyche_feel; half-life decay is
      // settled on read before each prompt.
      api.on("agent_end", async (event, ctx) => {
        await ensureTemplateReady();

        // Idempotent dedup: a given runId's agent_end is handled only once (channel-backed paths may re-dispatch).
        const runId = event.runId ?? ctx.runId;
        if (runId) {
          if (seenRuns.has(runId)) {
            log.debug(`agent_end: duplicate run ${runId} skipped`);
            return;
          }
          seenRuns.add(runId);
          // Bounded FIFO: evict the oldest runId so the dedup window holds the ~256 most-recent runs.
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
          // Fail-closed by design (unlisted agent or internal turn): reject silently, no log.
          return;
        }

        const outputs = extractTurnOutputs(event.messages);
        const hasOutput = outputs.textLength + outputs.voiceChars + outputs.stickerCount + outputs.mediaCount > 0;
        if (!hasOutput) {
          log.debug("agent_end: no assistant output, skip drain");
          return;
        }
        try {
          const now = Date.now();
          const key = decision.agentId as string;
          await store.withAgentLock(key, async () => {
            const s = await store.get(key);
            const resolved = resolveAgentState(s, config);
            // Billing by medium here; schedule-rate drift is applied in before_prompt_build.
            s.sleepiness = drainForTurn(s, resolved.sleepinessCfg, outputs);
            s.sleepinessAt = Math.max(now, s.sleepinessAt ?? now);
            s.emotions = drainDisgustForTurn(s, resolved.disgustCfg, outputs);
            s.updatedAt = Math.max(now, s.updatedAt ?? now);
            await store.set(key, s);
          });
          log.debug(`agent_end: output fatigue and disgust accrued for agent ${decision.agentId}`);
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

      // 6. User-facing slash command /psyche (status / verbose / mood / mood reset / schedule / help).
      // The host handles provenance/authorization at the command layer (requireAuth); the handler
      // applies the same whitelist gate as tools.
      api.registerCommand(createPsycheCommand({ store, getConfig: () => config }) as never);
      log.info("registration complete: stores opened, hooks, tools and /psyche command registered");
    } catch (error) {
      log.error(`registration failed; plugin stays dormant: ${errText(error)}`);
    }
  },
});
