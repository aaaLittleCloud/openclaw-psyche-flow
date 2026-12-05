// 注册逻辑冒烟：用模拟 api 调 register()，断言钩子与工具被正确注册。
import entry from "../dist/index.js";

const hooks = [];
const tools = [];
let keyedStore = null;

const fakeStore = {
  lookup: async () => undefined,
  register: async () => {},
  registerIfAbsent: async () => true,
};

const api = {
  pluginConfig: { whitelist: ["main"], defaultAgentId: "main" },
  on: (name, handler) => hooks.push({ name, handler }),
  registerTool: (tool) => tools.push(tool),
  runtime: {
    state: {
      openKeyedStoreV2: (opts) => {
        keyedStore = opts;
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
console.log("keyedStore namespace:", keyedStore?.namespace, "maxEntries:", keyedStore?.maxEntries);

const expectHooks = ["before_prompt_build", "agent_end"];
const expectTools = [
  "psyche_config_query", "psyche_config_set", "psyche_event_query", "psyche_event_set",
  "psyche_schedule_query", "psyche_schedule_set",
];
const hooksOk = expectHooks.every((h) => hooks.some((x) => x.name === h));
const toolsOk = expectTools.every((t) => names.includes(t));
const storeOk = keyedStore?.namespace === "psyche-flow" && keyedStore?.maxEntries === 64;

if (hooksOk && toolsOk && storeOk) {
  console.log("REGISTER SMOKE: PASS");
  process.exit(0);
} else {
  console.error("REGISTER SMOKE: FAIL", { hooksOk, toolsOk, storeOk });
  process.exit(1);
}
