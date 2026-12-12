// 注册逻辑冒烟：用模拟 api 调 register()，断言钩子与工具被正确注册。
import entry from "../dist/index.js";

const hooks = [];
const tools = [];
const keyedStores = [];

const fakeStore = {
  lookup: async () => undefined,
  register: async () => {},
  registerIfAbsent: async () => true,
};

const api = {
  pluginConfig: { whitelist: ["main"], defaultAgentId: "main" },
  registrationMode: "full",
  on: (name, handler) => hooks.push({ name, handler }),
  registerTool: (tool) => {
    if (typeof tool === 'function') {
      // factory 形式：注入可信会话上下文后展开工具数组
      const built = tool({ agentId: 'main', sessionKey: 'agent:main', sessionId: 's1', inputProvenance: { kind: 'external_user' } });
      if (Array.isArray(built)) tools.push(...built);
      else if (built) tools.push(built);
    } else {
      tools.push(tool);
    }
  },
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
};

entry.register(api);

// 场景二：cli-metadata 注册阶段，宿主隔离运行时（访问即抛错）。register 应提前返回、不触碰
// api.runtime、不注册钩子与工具；否则插件会进入 dormant（线上日志三层故障的根因之一）。
let cliMetaOk = false;
{
  let runtimeTouched = false;
  const cliMetaApi = {
    pluginConfig: {},
    registrationMode: "cli-metadata",
    on: () => { throw new Error("cli-metadata 阶段不应注册钩子"); },
    registerTool: () => { throw new Error("cli-metadata 阶段不应注册工具"); },
    runtime: {
      state: {
        openKeyedStoreV2: () => { runtimeTouched = true; throw new Error("cli-metadata 阶段不应触碰 runtime"); },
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
console.log("keyedStores:", keyedStores.map((s) => `${s.namespace}/${s.maxEntries}`).join(", "));

const expectHooks = ["before_prompt_build", "agent_end"];
const expectTools = [
  "psyche_config_query", "psyche_config_set", "psyche_event_query", "psyche_event_set",
  "psyche_schedule_query", "psyche_schedule_set", "psyche_state_reset",
];
const hooksOk = expectHooks.every((h) => hooks.some((x) => x.name === h));
const toolsOk = expectTools.every((t) => names.includes(t));
const storeOk = keyedStores.some((s) => s.namespace === "psyche-flow" && s.maxEntries === 64)
  && keyedStores.some((s) => s.namespace === "psyche-flow-template");

// 运行时冒烟：真实触发两个钩子，确认注入有输出、agent_end 不抛错。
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

  // 工具冒烟：真实调用 psyche_config_query，确认 execute 返回 ok。
  const configQuery = tools.find((t) => t.name === "psyche_config_query");
  const toolRes = await configQuery.execute("c1", {});
  toolOk = !!(toolRes && toolRes.details && toolRes.details.ok === true);
  console.log("tool psyche_config_query summary:", toolRes?.details?.summary);
} catch (error) {
  console.error("RUNTIME SMOKE: hook/tool invocation threw", error);
}

if (hooksOk && toolsOk && storeOk && injectOk && endOk && toolOk && cliMetaOk) {
  console.log("SMOKE: PASS");
  process.exit(0);
} else {
  console.error("SMOKE: FAIL", { hooksOk, toolsOk, storeOk, injectOk, endOk, toolOk, cliMetaOk });
  process.exit(1);
}
