import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { resolveConfig, resolveForAgent, type ResolvedConfig } from "./src/config.js";
import { AgentStateStore } from "./src/state-store.js";
import {
  TemplateStore, ScheduleStore, templateFromConfig, scheduleFromConfig, mergeTemplateConfig,
} from "./src/template.js";
import { authorizeInjection, type AgentContextLike } from "./src/whitelist.js";
import { step } from "./src/model/step.js";
import { stepContext } from "./src/step-context.js";
import { extractOutputs } from "./src/adapters/outputs.js";
import { rollEvents, expireEffects } from "./src/events.js";
import { renderInjection } from "./src/injection.js";
import { createTools } from "./src/tools.js";
import { createPsycheCommand } from "./src/commands.js";
import { createLog } from "./src/log.js";
import type { AgentState } from "./src/types.js";

const errText = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const SHUTDOWN_FLUSH_MS = 8000;

export default definePluginEntry({
  id: "psyche-flow",
  name: "PsycheFlow",
  description: "Living inner state for OpenClaw agents: Plutchik emotions, two-process sleepiness, friction, a schedule and cron events.",
  register(api) {
    const log = createLog(api.logger);
    try {
      if (api.registrationMode === "cli-metadata") {
        log.debug("registration skipped in cli-metadata mode");
        return;
      }

      const pluginRaw = api.pluginConfig ?? {};
      let config: ResolvedConfig = resolveConfig(pluginRaw);

      const backend = api.runtime.state.openKeyedStoreV2<AgentState>({
        namespace: "psyche-flow", maxEntries: 64,
      });
      const store = new AgentStateStore(backend, () => config, undefined, log);
      api.lifecycle?.onDispose?.(() => store.flushAll(SHUTDOWN_FLUSH_MS));

      const templateBackend = api.runtime.state.openKeyedStoreV2<Record<string, unknown>>({
        namespace: "psyche-flow-template", maxEntries: 8,
      });
      const templateStore = new TemplateStore(templateBackend, "config:template", log);
      const scheduleBackend = api.runtime.state.openKeyedStoreV2<Record<string, unknown>>({
        namespace: "psyche-flow-schedule", maxEntries: 8,
      });
      const scheduleStore = new ScheduleStore(scheduleBackend, "config:schedule", log);

      // Single-source config: persisted template fills fields the admin did not set in openclaw.json.
      let templateReady: Promise<void> | null = null;
      const ensureTemplateReady = (): Promise<void> => {
        if (!templateReady) {
          templateReady = (async () => {
            const persisted = await templateStore.load();
            const persistedSchedule = await scheduleStore.load();
            config = resolveConfig(mergeTemplateConfig(pluginRaw, persisted, persistedSchedule));
            log.info("global config resolved from a single source");
          })();
        }
        return templateReady;
      };

      // before_prompt_build: advance time + roll events through the one step() operator, then pure render.
      api.on("before_prompt_build", async (_event, ctx) => {
        await ensureTemplateReady();
        const decision = authorizeInjection({
          agentId: ctx.agentId, sessionKey: ctx.sessionKey,
          inputProvenance: ctx.inputProvenance as AgentContextLike["inputProvenance"],
        }, config);
        if (!decision.allowed || !decision.agentId) return;
        const key = decision.agentId;

        try {
          const now = Date.now();
          const view = await store.withAgentLock(key, async () => {
            const base = await store.get(key);
            const cfg = resolveForAgent(config, base.overrides);
            const { env } = stepContext(cfg, now, base.scheduleItems);

            // Events decide WHAT fired (pure); step() decides HOW state changes.
            const roll = rollEvents(base, cfg, now, cfg.timezone);
            const rolled: AgentState = {
              ...base,
              activeEffects: expireEffects(roll.activeEffects, now),
              eventLastHit: roll.eventLastHit,
              eventLastMinute: roll.eventLastMinute,
            };
            let result = step(rolled.core, now, env);
            for (const f of roll.fired) {
              result = step(result.state, now, env, {
                mood: f.emotionDelta, sleepinessDelta: f.sleepinessDelta,
              });
            }
            const next: AgentState = { ...rolled, core: result.state };
            await store.set(key, next);
            return { state: next, cfg, result };
          });

          const dynamic = renderInjection(
            view.state, view.cfg, now,
            view.result.state.logits, view.result.sleepiness, view.result.state.irritation,
          );
          if (dynamic === "") {
            log.error(`before_prompt_build: guard exceeds the ${config.injectionMode} budget for agent ${key}`);
          } else {
            log.debug(`before_prompt_build: appended ${[...dynamic].length} chars for agent ${key}`);
          }
          return { appendContext: dynamic };
        } catch (error) {
          log.warn(`before_prompt_build failed: ${errText(error)}`);
          return;
        }
      });

      // agent_end: durable, restart-safe idempotent output accrual through the same step().
      api.on("agent_end", async (event, ctx) => {
        await ensureTemplateReady();
        const decision = authorizeInjection({
          agentId: ctx.agentId, sessionKey: ctx.sessionKey,
          inputProvenance: ctx.inputProvenance as AgentContextLike["inputProvenance"],
        }, config);
        if (!decision.allowed || !decision.agentId) return;
        const key = decision.agentId;

        const runId = event.runId ?? ctx.runId;
        if (!(await store.claimRun(key, runId))) {
          log.debug(`agent_end: duplicate run ${String(runId)} skipped`);
          return;
        }

        const outputs = extractOutputs(event.messages);
        if (outputs.textLength + outputs.voiceChars + outputs.stickerCount + outputs.mediaCount <= 0) return;

        try {
          const now = Date.now();
          const next = await store.withAgentLock(key, async () => {
            const base = await store.get(key);
            const cfg = resolveForAgent(config, base.overrides);
            const { env } = stepContext(cfg, now, base.scheduleItems);
            const result = step(base.core, now, env, { outputs });
            return { ...base, core: result.state };
          });
          await store.commit(key, next);
          log.debug(`agent_end: fatigue and friction accrued for agent ${key}`);
        } catch (error) {
          log.warn(`agent_end failed: ${errText(error)}`);
        }
      });

      const deps = {
        store,
        getConfig: () => config,
        setConfig: (next: ResolvedConfig) => {
          config = next;
          void templateStore.save(templateFromConfig(next));
        },
        setSchedule: (items: ResolvedConfig["scheduleItems"]) => {
          config = { ...config, scheduleItems: items };
          void scheduleStore.save(scheduleFromConfig(config));
        },
      };
      api.registerTool(
        ((toolContext: AgentContextLike) => createTools(deps, toolContext)) as never,
        { optional: false },
      );
      api.registerCommand(createPsycheCommand({ store, getConfig: () => config }) as never);
      log.info("registration complete: 1.0 single-step engine, tools and /psyche ready");
    } catch (error) {
      log.error(`registration failed; plugin stays dormant: ${errText(error)}`);
    }
  },
});
