# OpenClaw 版「心灵流动」插件实施计划（openclaw-psyche-flow）· 定稿

> 依据**本机已安装的 `openclaw@2026.11.5` SDK 类型定义**与**开发者自己已真机验证的 `CloudGlide` 插件源码**
> 逐条核实，目标是一次性做对、不返工。此前标注为「需验证」的风险项，本稿均已落到确切 API 或明确收口为 P0 的一次性 spike。

---

## 0. 本机事实核查（这是「万无一失」的地基）

| # | 事实 | 证据 |
|---|------|------|
| 1 | OpenClaw SDK 版本 **2026.11.5**，装在项目里（非全局） | `node_modules/openclaw/package.json` |
| 2 | CLI 入口 `node_modules/.bin/openclaw.cmd` → `openclaw.mjs`；运行需在项目目录 + 三个 `OPENCLAW_*` 环境变量指向 `.openclaw-state` | 用户说明 |
| 3 | 当前目录 `CloudGlide` 本身是已发布、已真机验证的 OpenClaw 插件（v0.1.3，`peerDependencies.openclaw >= 2026.11.5`） | `package.json`、`README-zh.md` |
| 4 | 本机已配置：Gateway `mode: local`，模型 `deepseek/deepseek-flash`，无显式 `agents.entries` ⇒ 隐式 agent 为 **`main`**；`cloud-glide` 已启用 | `.openclaw-state/openclaw.json` |
| 5 | **插件安装必须走 `npm pack` + `npm-pack:` 产物**；`--link`/`plugins.load.paths` 会报「captured source」起不来 | `README-zh.md` 第九节 |

以下每一项都对照 SDK `.d.ts`（`node_modules/openclaw/dist/config-contracts-DRtc9ppD.d.ts`，下称 **contracts**）或 CloudGlide 源码核实：

| # | API 事实 | 证据 |
|---|----------|------|
| A | 入口 `definePluginEntry({ id, name, description, register(api) })`，import 自 `openclaw/plugin-sdk/plugin-entry` | CloudGlide `index.ts:1,14` |
| B | `api.pluginConfig` = 插件自身配置（原始对象）；`api.config` = 宿主全量配置；`api.runtime.config.current()` = 运行时配置快照 | contracts:59605–59606；CloudGlide `agents.ts:54` |
| C | `api.logger`（`info/warn/error`） | contracts:59614；CloudGlide `index.ts:22` |
| D | `api.registerTool(tool, opts?)`；工具参数用**纯 JSON Schema**（CloudGlide 明确注释：不要用 TypeBox，避免编译宿主出问题）；tool 形态 `{ name, label?, description, parameters, async execute() → { content:[{type:'text',text}], details? } }` | contracts:59644；CloudGlide `tools.ts:7,27-109` |
| E | `api.on(hookName, handler, opts?)` 注册类型化钩子；`opts` 支持 `priority` / `registrationId` / `timeoutMs` /（`before_prompt_build` 专属 `requiresToolAuthority`） | contracts:59808、22007–22030 |
| F | **`before_prompt_build`**：event = `{ prompt, currentUserMessage?, currentUserMessageId?, messages }`；ctx = `PluginHookAgentContext`（含 `agentId?`/`sessionKey?`/`sessionId?`/`inputProvenance?` 等）；返回 `{ systemPrompt?, prependContext?, appendContext?, toolsAllow?, prependSystemContext?, appendSystemContext? }` | contracts:21400–21433、21338–21379 |
| G | **`agent_end`**：event = `{ runId?, messages, success, error?, durationMs? }`（`messages` 为本轮消息）；是「观察钩子，本轮后 fire-and-forget」 | contracts:22104–22110 |
| H | **`llm_output`**：event 含 `assistantTexts[]`、`prompt?`；**`before_agent_reply`**：event = `{ cleanedBody }` | contracts:22072–22103、22032–22034 |
| I | **后台推理**：`api.runtime.subagent.complete({ agentId, message, extraSystemPrompt?, timeoutMs?, signal? }) → { text }`（官方「tool-free 后台推理」，按该 agent 的 subagent 模型策略）。**`api.runtime.llm.complete` 会拒绝插件后台调用（`Async work scope is closed`），必须用 `subagent.complete`** | contracts:63620；CloudGlide `write.ts:57-82` |
| J | `api.runtime.subagent.run({ sessionKey, message, promptMode?, deliver?, idempotencyKey? }) → { runId }`；`waitForRun({ runId, timeoutMs }) → { status }` | contracts:63633–63634；CloudGlide `write.ts:207,226` |
| K | **插件持久化**：`api.runtime.state.openKeyedStoreV2({ namespace, maxEntries }) → { lookup(key), register(key,value), registerIfAbsent, entries, delete, clear, … }`（全 async；旧同步 API 2027-01 移除，禁用） | contracts:61158、6932–6997；CloudGlide `state.ts:295-303` |
| L | **后台调度**：`api.registerService({ apiVersion:2, id, reload:{configPrefixes}, start(ctx), stop() })`；`ctx.scheduler.schedule({ id, atMs, run }) → { cancel }`；`ctx.scheduler.signal` | CloudGlide `index.ts:34-40`、`service.ts:11-14,104-108` |
| M | **钩子权限开关**（本版本 schema）：`plugins.entries.<id>.hooks.{ allowPromptModification, allowConversationAccess, timeoutMs, timeouts }` | `types-vY8w_9P4.d.ts:7847-7852` |
| N | agent 名单解析：`agents.entries` 的键 → 否则 `agents.list[].id` → 否则隐式 `"main"`；id 校验 `/^[a-z0-9][a-z0-9_-]{0,63}$/i` | CloudGlide `agents.ts:10-47` |
| O | subagent 会话键格式：`agent:<agentId>:subagent:<name>` | CloudGlide `config.ts:100-107` |
| P | Gateway RPC（供 Control UI）：`api.registerGatewayMethod(method, handler, opts)` | contracts:59663 |

**唯一未被开发者现有代码「真机跑过」的 API 是 `api.on("before_prompt_build", …)`（CloudGlide 走的是调度器 + subagent，不用提示词注入）。** 它的类型已由 F 完全证实；但「注入是否出现在真实会话」这条链必须用一次最小 spike 当场证明（见 §6 的 P0 门禁）。

---

## 1. 范围（不变，与 OpenClaw 内置能力去重）

- **删除**：人格（→ `SOUL.md`）、淡忘记忆/自动提炼（→ 内置 memory-core / active-memory）。
- **保留（OpenClaw 没有的差异化核心）**：
  1. 情绪分布（8 类，半衰期回归平静，模型每轮 6:4 更新）
  2. 困倦感（0–100，回复耗能/睡眠恢复/活动消耗/向基线收敛）
  3. 分类日程（7 类，各类每小时精力变化 + 情绪偏向漂移）
  4. cron 随机事件（五段 cron + 概率掷骰 + 互斥组 + 冷却 + 效果时长）
  5. 模型工具（`psyche_schedule_set/query`、`psyche_event_set/query`、`psyche_config_set/query`，config 只覆盖情绪/困倦/事件/测试模式）
  6. 测试模式（虚拟时钟 timeScale + 状态重置）
  7. 白名单门控（按 agent 或 sessionKey）

---

## 2. 目标架构（只使用上面已核实 API）

```
openclaw-psyche-flow/
├── package.json            # openclaw.extensions=["./dist/index.js"]；peerDeps openclaw >= 2026.11.5；deps 空
├── openclaw.plugin.json    # id/name/categories/contracts.tools/configSchema/uiHints/configGroups
├── assets/icon.png + assets/activity.svg
├── src/
│   ├── index.ts            # definePluginEntry：组装 hook/工具/state（注册整体 try/catch，绝不把 Gateway 带崩）
│   ├── config.ts           # DEFAULTS + resolveConfig(api.pluginConfig)（纯函数，永不 throw）
│   ├── state.ts            # openKeyedStore(api) + 内存缓存 + hydrate/flush（照抄 CloudGlide 的降级与超时策略）
│   ├── emotions.ts / energy.ts / schedule.ts / events.ts / budget.ts   # 纯逻辑平移（.mjs→.ts）
│   └── tools.ts            # 6 个工具（纯 JSON Schema）
└── test/                   # node --test：纯逻辑 + 宿主注册 + state 降级
```

**每轮数据流**（与 DSH 语义对齐，但落点换成已核实的 OpenClaw 钩子）：

```
用户消息 → api.on("before_prompt_build")：
    白名单/身份失败 → 不返回任何注入（fail-closed）
    读会话态 → 推进情绪/精力/日程漂移/cron 掷骰/效果过期
    → 渲染注入块（时刻/活动 → 情绪 → 困倦 → 日程/事件 → 行为指令）
    → return { appendSystemContext: 稳定行为指引, appendContext: 动态状态块 }
→ 模型回复 → api.on("agent_end")：
    按最终回复长度 drain 精力（写盘）
    await：subagent.complete 做情绪更新 → 解析 JSON → 6:4 混合 → 写盘
      （必须在钩子作用域内完成，否则宿主关闭 async work scope 会拒绝 subagent 调用）
```

**为什么不用 `registerService`/调度器**：DSH 的情绪/精力/事件是「状态访问时惰性推进」，不需要后台定时器；只有「无对话也要推进」才需要 service（本版不做，见 §8 可选项）。这让核心链路最小、最少出错面。

---

## 3. 精确 API 映射（定稿）

### 3.1 提示词注入 → `api.on("before_prompt_build", handler)`

```ts
api.on("before_prompt_build", (event, ctx) => {
  const id = ctx.sessionKey ?? ctx.agentId;      // F：ctx 含 sessionKey/agentId
  if (!id || !isWhitelisted(id, config)) return; // fail-closed：身份缺失绝不注入
  const block = renderBlock(stateFor(id), config, now, timezone);
  return {
    appendSystemContext: STABLE_GUIDANCE,        // 恒定的「自然体现状态/不提数值」指引，量小
    appendContext: block,                         // 每轮动态状态块，≤ budgetChars
  };
}, { timeoutMs: 2000 });
```

要点：
- **预算**：`appendSystemContext` 受 25% 窗口上限约束，只放很短常量；动态块走 `appendContext`，仍由 `budgetChars`（默认 1200）自管。
- **不堆积**：注入是逐轮临时上下文，不写 transcript，天然只有一份（DSH 的「原位替换」优化无需实现）。
- **门控**：身份取不到（`sessionKey`/`agentId` 都空）→ 不注入；白名单外 → 不注入；`inputProvenance.kind !== "external_user"`（如 `inter_session`/`internal_system`）→ 默认不注入，避免把状态块泄漏进 subagent/工具回合（**P0 spike 确认 gating 语义**）。

### 3.2 每轮收尾 → `api.on("agent_end", handler)`（需要 `allowConversationAccess`）

- **精力 drain**：从 `event.messages` 取最终 assistant 文本长度 → 先按日程类型推进精力，再扣 `length × drainPerReplyChar` → 写盘。
- **情绪更新**（默认开，防抖 2 分钟、超时 8 秒、失败跳过）：
  1. 从 `event.messages` 取最后一条 user 文本 + 最后一条 assistant 文本（各 ≤400 字）。
  2. `if (!event.success || 空文本 || 防抖未过 || 非白名单) return`。
  3. await：`api.runtime.subagent.complete({ agentId: resolveAgentId(ctx), message: exchange, extraSystemPrompt: EMOTION_PROMPT, timeoutMs: 8000 })`。
  4. `await (parse → blend(6:4) → normalize → save)`，失败只记 diagnostics，**绝不 throw**。
- `subagent.complete` 是 request-scoped：必须在 `agent_end` 钩子返回前 await 完成，否则宿主关闭 async work scope 会以 `Async work scope is closed` 拒绝（实测已触发）。8s 超时保证不超 30s 钩子预算。

### 3.3 后台推理 → `api.runtime.subagent.complete`（关键纠正）

- **禁用 `api.runtime.llm.complete`**：它拒绝插件后台调用（CloudGlide 实测注释 `write.ts:57-59`）。
- `subagent.complete` 是「tool-free 后台推理，按现有 subagent 模型策略」——情绪更新只需一段文本推理，正合适；本机就是 `deepseek/deepseek-flash`。
- `agentId` 取 `ctx.agentId`，缺省回退配置的 `defaultAgentId`（本机 `main`）；`agentId` 无效则跳过（不崩）。

### 3.4 工具 → `api.registerTool` + 纯 JSON Schema + `contracts.tools`

- 6 个工具参数用**纯 JSON Schema**（照抄 CloudGlide `tools.ts:7-12` 的 `EMPTY_PARAMS` 风格），不用 TypeBox。
- `execute` 内二次校验白名单；任何异常 catch 返回 `{content:[{type:'text',text:失败原因}]}`，**永不 throw**。
- 清单 `contracts.tools` 列出全部 6 个工具名；可选工具用 `optional:true` + `tools.allow`（若想默认隐藏 config 工具）。
- 工具引导用 `promptGuidance`（仅在工具可调用时注入），替换 DSH 的 `toolHint` 尾巴。

### 3.5 状态持久化 → `api.runtime.state.openKeyedStoreV2`（照抄 CloudGlide 的健壮写法）

- namespace `openclaw-psyche-flow`；`maxEntries` 设上限（每会话一条，如 64）。
- 会话态键 = `session:<sessionKey>`（或 `agent:<agentId>`，见 §3.6）；全局日程/事件放 plugin config（不另开文件）。
- 照抄 CloudGlide `state.ts` 的防御：`openKeyedStoreV2` 不可用 → **内存降级**（`typeof open === "function"` 探测）；每次 `flush` 用 `Promise.race` 5 秒超时；`hydrate` 时对持久化值做形状校验（畸形数据绝不进注入块）；用 `lookup`+`register`（**不用** 2027 要删的同步 `update`/`deleteIf`）。

### 3.6 白名单 → 按 `agentId` 门控（复用 CloudGlide 的 roster 解析）

- 配置 `whitelist: string[]`（agent id，≤10）+ `allSessions`（默认 false）+ `defaultAgentId`（默认 `main`）。
- `isWhitelisted(ctx)`：`allSessions || whitelist.includes(ctx.agentId)`；`ctx.agentId` 缺失时用 `sessionKey` 前缀/`api.runtime.config.current()` 反查，反查失败 → **fail-closed**。
- 会话列表（供面板勾选）用 CloudGlide `agents.ts` 的 `readHostAgents`（`api.runtime.config.current()` → `agents.entries`/`agents.list`/隐式 `main`）。

### 3.7 设置面板 → 可推迟，先 `configSchema` 跑通

- `openclaw.plugin.json` 的 `configSchema` + `uiHints` + `configGroups`（CloudGlide 已示范完整写法，照抄结构）。
- P3 再上 Control UI 页 + `api.registerGatewayMethod`；P0–P2 用 `configSchema` + `.openclaw-state/openclaw.json` 手写配置即可验证。

---

## 4. 「万无一失」的纪律（每一条都对应 CloudGlide 已证实的做法）

1. **注册整体 try/catch**：`register(api)` 任何失败只 `console.warn`，绝不让 Gateway 起不来（CloudGlide `index.ts:20-44`）。
2. **一切外部服务先 `typeof x === "function"` 探测再调用**（store、subagent、scheduler、config.current），不可用即降级（内存态/跳过推理/跳过注入）。
3. **注入 provider 永不 throw、白名单外返回空**；工具 `execute` 永不 throw；钩子 handler 永不 throw。
4. **每次写盘有超时**（CloudGlide 的 5s `Promise.race`）；持久化是 best-effort，失败不阻断主流程。
5. **模型推理有超时 + 信号**（情绪更新 8s）；`subagent.complete` 失败只记 diagnostics，情绪不变。
6. **身份缺失一律 fail-closed**：拿不到 `agentId/sessionKey` 就不注入、不落盘、工具拒绝。
7. **数值/时间统一 clamp 与 `personaNow()`**（虚拟时钟）；cron 互斥组概率和 ≤1 硬校验、非法整批拒绝不部分写入（DSH 语义原样保留）。
8. **崩溃安全**：状态键值只写 JSON 兼容数据；hydrate 做形状校验；损坏回退默认。

---

## 5. 分阶段实施计划（每阶段有硬门禁）

### P0 — 骨架 + 纯逻辑平移 + 最小注入（含两次 spike）

1. 手写 `package.json` + `openclaw.plugin.json`（照抄 CloudGlide 的元数据结构）。
2. `lib/*.mjs` → `src/*.ts` 纯逻辑平移（去掉 persona/memory），附 `node --test` 单测。
3. `src/state.ts` 照抄 CloudGlide 的 keyed store 降级/超时/校验。
4. **Spike A（唯一未真机验证的 API）**：`api.on("before_prompt_build", …)` 返回一个静态 `appendContext`，在真实会话确认注入生效；同时确认 `inputProvenance` 门控语义。
5. **Spike B**：`api.on("agent_end", …)` 里 fire-and-forget 调 `subagent.complete` 打一次 DeepSeek Flash，确认「后台推理」链路可用、返回文本、`llm.complete` 确实被拒。
6. 注册 6 个工具。
7. **门禁**：`npx openclaw plugins validate/build/install(npm-pack)/inspect --runtime` 全绿 + Spike A/B 通过，否则不进 P1。

### P1 — 状态推进 + 收尾钩子
- 情绪/精力在注入链路推进；`agent_end` 里 drain + 情绪 6:4 更新；白名单/身份门控落地。
- **门禁**：多轮对话后情绪/精力按时间正确演进，情绪更新命中、失败跳过。

### P2 — cron 事件 + 日程漂移 + 测试模式
- 五段 cron 掷骰/互斥组/冷却/效果过期；7 类日程精力率 + 情绪漂移；`timeScale` + 重置。
- **门禁**：事件到点命中、互斥组超 1 被拒、测试模式加速可观察。

### P3 — 面板 + 白名单 UI + 打包发布
- Control UI + Gateway RPC + 白名单列表；资产；README（权限声明、隐私、`allowConversationAccess` 为何需要）；`npm pack` + `npm-pack:` 实测安装。

---

## 6. 本机验证/验收命令

> 开工准备已实测（2026.12.03）：
> - 依赖已钉 **`openclaw@2026.11.5`** + `typescript@7.0.2`（`^2026.11.5` 会漂到 2026.12.1，必须精确钉版）。
> - `npm run build`（tsc）编译通过，产出 `dist/index.js`。
> - `openclaw.plugin.json` 通过宿主 `loadPluginManifest` 清单校验（id/contracts.tools/configSchema 均合法）。
>
> ⚠️ **`openclaw plugins validate --root .` 与 `plugins build --root .` 对本插件不适用**：它们走
> `getToolPluginMetadata`，只认 `defineToolPlugin` 的静态工具元数据；`definePluginEntry` + `api.registerTool`
> 型插件（本插件与 CloudGlide 同型）会报「does not expose tool or feature authoring metadata」。
> **已用 CloudGlide 对照复现同一报错**，确认是命令选型问题、非本插件缺陷。真正的作者门禁是
> `npm run build`（tsc）+ 清单 JSON 合法 +（P0 起）`plugins install` + `inspect --runtime`。

本机在项目目录内用 `node scripts/cli-run.mjs` 跑 CLI（`openclaw` 非全局；此 runner 已修正 CloudGlide 版 `--fn-file` 解析 bug）：

```bash
# 准备期已验证
npm run build                         # tsc 编译，产出 dist/index.js

# P0 起才需要（真机安装/验收）
npm pack
node scripts/cli-run.mjs plugins install npm-pack:./openclaw-psyche-flow-0.1.0.tgz --force --accept-capabilities
node scripts/cli-run.mjs plugins enable psyche-flow
node scripts/cli-run.mjs plugins inspect psyche-flow --runtime --json   # 期望 status=loaded
```

> 装到哪个 profile：runner 默认指向本地 `.openclaw-state`；要复用 CloudGlide 的 `main` + deepseek-flash
> profile，跑 CLI 前先设 `OPENCLAW_STATE_DIR=..\CloudGlide\.openclaw-state`、`OPENCLAW_CONFIG_PATH=..\CloudGlide\.openclaw-state\openclaw.json`。

启用白名单 + 权限（写入 `.openclaw-state/openclaw.json`）：

```json5
{
  "plugins": { "entries": {
    "psyche-flow": {
      "enabled": true,
      "hooks": { "allowConversationAccess": true, "allowPromptModification": true },
      "config": { "whitelist": ["main"], "defaultAgentId": "main" }
    }
  } }
}
```

本机 agent 为 `main`（隐式）、模型 `deepseek/deepseek-flash`，验收时：
- 问 `main` agent 一句「用 psyche_config_query 看看我的状态」→ 应返回情绪/困倦/事件/测试模式摘要。
- 连续多轮后情绪与困倦随时间变化；很困时回复出现「简短」倾向。

---

## 7. 风险收口表（原 8 条 → 现状）

| 原风险 | 现状 |
|--------|------|
| 插件 API experimental | 已钉 **2026.11.5**，`peerDependencies` + `compat.pluginApi` 固定 |
| fire-and-forget 模型调用 | 已确认用 **`subagent.complete`**（`llm.complete` 被拒）；Spike B 实测 |
| 会话身份口径 | 已确认 `before_prompt_build` ctx 含 `agentId/sessionKey/inputProvenance`；按 agentId 门控 + fail-closed |
| 状态持久化 | 已确认 **`openKeyedStoreV2`**（CloudGlide 全套降级/超时/校验可照抄） |
| 上下文预算 | `appendContext` 无 25% 上限，动态块走它；`appendSystemContext` 只放常量 |
| 与内置能力重叠 | 人格/记忆已删；`SOUL.md`、memory-core 不碰 |
| 插件全权限运行 | 文档写明 `plugins.allow/deny` + 权限声明 + 隐私 |
| `before_prompt_build` 未真机验证 | 唯一残余：P0 Spike A 当场证明（类型已完全证实，风险已极低） |

---

## 8. 明确不做 / 可选项

- **不做**：人格、记忆、后台「无对话也推进」（惰性推进已覆盖需求）、`llm.complete`、同步 keyed store 的 `update/deleteIf`（2027 删除）、`--link` 安装。
- **可选（后续）**：`registerService` + 调度器做「无对话时情绪也随时间走」；`scheduleSessionTurn` 让 cron 事件独立于对话触发。
