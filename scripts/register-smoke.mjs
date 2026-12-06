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

if (hooksOk && toolsOk && storeOk) {
  console.log("REGISTER SMOKE: PASS");
  process.exit(0);
} else {
  console.error("REGISTER SMOKE: FAIL", { hooksOk, toolsOk, storeOk });
  process.exit(1);
}
