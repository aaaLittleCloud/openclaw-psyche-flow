// Registration smoke: call register() with a mock api, assert hooks and tools are registered correctly.
import entry from "../dist/index.js";

const hooks = [];
const tools = [];
const commands = [];
const keyedStores = [];
const logs = [];
let disposeFn = null;

const fakeStore = {
  lookup: async () => undefined,
  register: async () => {},
  registerIfAbsent: async () => true,
};

const logger = {
  debug: (message) => logs.push(["debug", message]),
  info: (message) => logs.push(["info", message]),
  warn: (message) => logs.push(["warn", message]),
  error: (message) => logs.push(["error", message]),
};

const api = {
  pluginConfig: { whitelist: ["main"] },
  registrationMode: "full",
  logger,
  on: (name, handler) => hooks.push({ name, handler }),
  registerTool: (tool) => {
    if (typeof tool === 'function') {
      // factory form: inject the trusted session context and spread the tool array
      const built = tool({ agentId: 'main', sessionKey: 'agent:main', sessionId: 's1', inputProvenance: { kind: 'external_user' } });
      if (Array.isArray(built)) tools.push(...built);
      else if (built) tools.push(built);
    } else {
      tools.push(tool);
    }
  },
  registerCommand: (command) => { commands.push(command); },
  runtime: {
    state: {
      openKeyedStoreV2: (opts) => {
        keyedStores.push(opts);
        return fakeStore;
      },
    },
    subagent: {
      complete: async () => ({ text: "" }),
    },
  },
  lifecycle: {
    onDispose: (fn) => { disposeFn = fn; return () => {}; },
  },
};

entry.register(api);

// Scenario 2: cli-metadata registration stage, the host isolates the runtime (accessing it throws).
// register should return early, not touch api.runtime, and not register hooks or tools; otherwise the
// plugin enters dormant (one root cause of a three-layer production log failure).
let cliMetaOk = false;
{
  let runtimeTouched = false;
  const cliMetaApi = {
    pluginConfig: {},
    registrationMode: "cli-metadata",
    on: () => { throw new Error("should not register hooks during cli-metadata"); },
    registerTool: () => { throw new Error("should not register tools during cli-metadata"); },
    runtime: {
      state: {
        openKeyedStoreV2: () => { runtimeTouched = true; throw new Error("should not touch runtime during cli-metadata"); },
      },
      subagent: { complete: async () => ({ text: "" }) },
    },
  };
  try {
    entry.register(cliMetaApi);
  } catch (error) {
    console.error("CLI-METADATA SMOKE: register threw", error);
  }
  cliMetaOk = !runtimeTouched;
}

const names = tools.map((t) => t.name).sort();
console.log("hooks:", hooks.map((h) => h.name).join(", "));
console.log("tools:", names.join(", "));
console.log("commands:", commands.map((c) => c.name).join(", "));
console.log("keyedStores:", keyedStores.map((s) => `${s.namespace}/${s.maxEntries}`).join(", "));

const expectHooks = ["before_prompt_build", "agent_end"];
const expectTools = [
  "psyche_config_query", "psyche_config_set", "psyche_event_query", "psyche_event_set",
  "psyche_feel", "psyche_schedule_query", "psyche_schedule_set", "psyche_state_reset",
];
const hooksOk = expectHooks.every((h) => hooks.some((x) => x.name === h));
const toolsOk = expectTools.every((t) => names.includes(t));
const storeOk = keyedStores.some((s) => s.namespace === "psyche-flow" && s.maxEntries === 64)
  && keyedStores.some((s) => s.namespace === "psyche-flow-template")
  && keyedStores.some((s) => s.namespace === "psyche-flow-schedule");

// P0 contract: the disposer registered via onDispose must return a Promise (the host awaits its return
// value; otherwise shutdown does not wait for flushAll, causing "fake await" data loss). Call it once here,
// assert it returns a Promise and settles normally.
let disposeOk = false;
try {
  const d = disposeFn?.();
  disposeOk = typeof disposeFn === "function" && d instanceof Promise;
  if (disposeOk) await d;
} catch (error) {
  console.error("DISPOSE SMOKE: dispose() threw", error);
}

// Runtime smoke: actually fire the two hooks, confirm the injection has output and agent_end does not throw.
const beforeBuild = hooks.find((h) => h.name === "before_prompt_build");
const agentEnd = hooks.find((h) => h.name === "agent_end");
const ctx = {
  agentId: "main",
  sessionKey: "agent:main",
  sessionId: "s1",
  inputProvenance: { kind: "external_user" },
};
let injectOk = false;
let endOk = false;
let toolOk = false;
let commandOk = false;
try {
  const result = await beforeBuild.handler({ prompt: "hi", messages: [] }, ctx);
  // Must NOT return systemPrompt (it would replace the host's system prompt, dropping AGENTS.md etc.).
  injectOk = !!result
    && result.systemPrompt === undefined
    && typeof result.appendContext === "string"
    && result.appendContext.length > 0;
  console.log("inject appendContext preview:", JSON.stringify(result?.appendContext).slice(0, 140));
  await agentEnd.handler(
    { runId: "smoke-run-1", messages: [{ role: "assistant", content: "hello world" }], success: true },
    ctx,
  );
  endOk = true;

  // Tool smoke: actually call psyche_config_query, confirm execute returns ok.
  const configQuery = tools.find((t) => t.name === "psyche_config_query");
  const toolRes = await configQuery.execute("c1", {});
  toolOk = !!(toolRes && toolRes.details && toolRes.details.ok === true);
  console.log("tool psyche_config_query summary:", toolRes?.details?.summary);

  // Command smoke: invoke /psyche and /psyche verbose, confirm both return text.
  const psyche = commands.find((c) => c.name === "psyche");
  const cmdRes = await psyche.handler({ agentId: "main", sessionKey: "agent:main", args: "" });
  const verboseRes = await psyche.handler({ agentId: "main", sessionKey: "agent:main", args: "verbose" });
  commandOk = !!(cmdRes && typeof cmdRes.text === "string" && cmdRes.text.length > 0)
    && !!(verboseRes && typeof verboseRes.text === "string" && verboseRes.text.includes("detailed state"));
  console.log("command /psyche preview:", JSON.stringify(cmdRes?.text).slice(0, 100));
  console.log("command /psyche verbose preview:", JSON.stringify(verboseRes?.text).slice(0, 100));
} catch (error) {
  console.error("RUNTIME SMOKE: hook/tool invocation threw", error);
}

// Registration + hook runs should emit debug (stage entered/appended) and info (registration/template/drain).
const logLevels = [...new Set(logs.map(([level]) => level))];
const logOk = logLevels.includes("debug") && logLevels.includes("info");
console.log("log levels:", logLevels.join(", "));

const commandRegOk = commands.some((c) => c.name === "psyche");
if (hooksOk && toolsOk && storeOk && injectOk && endOk && toolOk && commandRegOk && commandOk && cliMetaOk && disposeOk && logOk) {
  console.log("SMOKE: PASS");
  process.exit(0);
} else {
  console.error("SMOKE: FAIL", { hooksOk, toolsOk, storeOk, injectOk, endOk, toolOk, commandRegOk, commandOk, cliMetaOk, disposeOk, logOk });
  process.exit(1);
}
