# PsycheFlow 用户说明书

[English](README.md) · 中文

PsycheFlow 是一个 [OpenClaw](https://docs.openclaw.ai) 插件：给你的 agent 注入「有生命的内心
状态」——一份每轮动态更新的情绪分布、困倦感、分类日程与 cron 随机事件，由 agent 用模型工具
自主维护。

> [!NOTE]
> 当前版本：0.4.0。情绪衰减/混合、困倦消耗、日程漂移与 cron 随机事件全链路已单测覆盖（121 个）。

---

## 一、它做什么

| 系统 | 建模什么 | 发生了什么 |
| --- | --- | --- |
| 情绪分布 | 8 类情绪（愉悦/悲伤/愤怒/平静/恐惧/厌恶/惊讶/轻蔑），和恒为 1 | 非平静情绪按半衰期回归基线；后台模型每轮提出新分布，与当前 6:4 混合（带置信度门槛与防抖） |
| 困倦感 | 0–100，初始 0 | 工作/运动等活动升高、仅睡眠/休息降低，回复每字增加、空闲按 idlePerHour 缓慢升高（默认 +2/小时）；注入为 10 档软引导（只影响语气，不截断输出） |
| 分类日程 | 7 类活动（睡眠/休息/工作/运动/社交/娱乐/其他），每类每小时困倦速率可按 agent 编辑 | 睡眠/休息负向恢复、其余正向增加；进行中的活动让情绪向对应偏向漂移并调整困倦感 |
| cron 随机事件 | 5 字段 cron + 概率掷骰 | 支持互斥组、冷却与效果时长，可增减情绪与困倦感 |
| 白名单门控 | fail-closed | 仅白名单 agent 被注入并暴露工具 |

- agent 通过模型工具维护自己的状态，插件本身不改你的配置。
- 白名单只能由你在 `openclaw.json` 里改，模型工具碰不到。
- 共享状态（全局主日程与模板）只有你在 `openclaw.json` 里开启 `allowSharedSchedule` / `allowTemplateWrites`（默认 false）后，模型工具才能写；否则工具只改当前 agent。

---

## 二、边界与安全保证

| 问题 | 答案 |
| --- | --- |
| 会主动给我发消息吗？ | **不会。** 插件只向提示词注入状态块，不发任何消息。 |
| 会截断 agent 的输出吗？ | **不会。** 困倦感只是 10 档软引导（影响语气），永不截断、永不阻止输出。 |
| 不在白名单会受影响吗？ | **不会。** fail-closed：白名单之外的 agent 既不被注入、也不暴露工具。 |
| 模型能给自己"提权"吗？ | **不能。** 白名单只能你在 `openclaw.json` 里改，`psyche_config_*` 工具改不了白名单。 |
| 模型能改共享设置吗？ | **只有你显式开启才行。** `allowSharedSchedule` / `allowTemplateWrites` 默认 false；`scope=global` / `scope=template` 写入会在你于 `openclaw.json` 开启对应开关之前被拒绝。 |
| 会写文件/改我的配置吗？ | **不会。** 状态存在宿主的 keyed store 里，插件不写文件、不越权改配置。 |

---

## 三、安装

要求：Node.js ≥ 24.16.0（< 25）或 ≥ 26.1.0，OpenClaw ≥ 2026.11.5。

### 方式一：用户（已发布包）

```bash
openclaw plugins install openclaw-psyche-flow --accept-capabilities
openclaw plugins enable psyche-flow
openclaw plugins inspect psyche-flow --runtime --json   # 看到 loaded 即成功
```

### 方式二：开发者（从源码）

> [!WARNING]
> 必须装**打包产物**。`plugins install --link .` 和 `plugins.load.paths` 会让 Gateway
> sidecar 报 `Plugin entry is outside its captured source package` 起不来。

```bash
npm install
npm run build                  # TypeScript → dist/
npm pack                       # → openclaw-psyche-flow-0.4.0.tgz

openclaw plugins install npm-pack:./openclaw-psyche-flow-0.4.0.tgz --force --accept-capabilities
openclaw plugins enable psyche-flow
openclaw plugins inspect psyche-flow --runtime --json
```

预期：`status=loaded`、`imported=true`，两个钩子（`before_prompt_build`、`agent_end`）和七个工具。

卸载：

```bash
openclaw plugins uninstall psyche-flow --force
```

---

## 四、首次配置（最重要：白名单 + 钩子授权）

用终端命令配置：

```bash
openclaw config set plugins.entries.psyche-flow.hooks.allowPromptInjection true
openclaw config set plugins.entries.psyche-flow.hooks.allowConversationAccess true
openclaw config set plugins.entries.psyche-flow.config.whitelist '["main"]' --json
```

也可以打开 **设置 → 插件 → PsycheFlow**，或直接改 `openclaw.json`：

```json5
{
  "plugins": {
    "entries": {
      "psyche-flow": {
        "enabled": true,
        "hooks": {
          "allowPromptInjection": true,    // 允许向提示词注入状态块（before_prompt_build）
          "allowConversationAccess": true  // 允许读取对话内容（agent_end 情绪更新）
        },
        "config": {
          "whitelist": ["main"],       // 想让哪个 agent 拥有内在状态
          "allSessions": false,        // true 则对所有 agent 生效，忽略白名单
          "allowSharedSchedule": false, // true 则允许 agent 通过工具写全局主日程（scope=global）
          "allowTemplateWrites": false, // true 则允许 agent 通过工具写全局模板（scope=template）
          "voiceOutput": false,        // true 则按心情/困倦感在提示词里给出本轮发语音概率（给配了 TTS 的 agent 用）
          "defaultAgentId": "main",
          "timezone": "Asia/Shanghai",
          "budgetChars": 1200          // 注入块硬字符预算 200–4000
        }
      }
    }
  }
}
```

**`whitelist` 就是"给谁注入内在状态"。** 默认是空的（fail-closed），没加白名单之前什么都不发生。
两个钩子 OpenClaw 默认不授权，必须显式打开，否则注入和情绪更新都不会生效。

---

## 五、模型工具

装好并授权后，agent 会自动获得 7 个工具（也可以直接在对话里让它用）：

| 工具 | 作用 |
| --- | --- |
| `psyche_schedule_set` / `psyche_schedule_query` | 维护/查询分类日程（每周循环或单次日期；`scope=global` 需开启 `allowSharedSchedule`） |
| `psyche_event_set` / `psyche_event_query` | 维护/查询 cron 随机事件（互斥组、冷却、情绪/困倦增减） |
| `psyche_config_set` / `psyche_config_query` | 修改/查看安全配置（时区、预算、情绪更新、困倦、随机事件、按 agent 的七类日程速率；`scope=template` 需开启 `allowTemplateWrites`） |
| `psyche_state_reset` | 把当前 agent 状态重置为模板初始值（整体重置，或单独重置情绪/困倦/日程/事件/配置） |

白名单是唯一工具改不了的东西。

---

## 六、常用配置项

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `whitelist` | `[]` | 生效的 agent id（最多 10 个） |
| `allSessions` | `false` | `true` 则对所有 agent 生效，忽略白名单 |
| `allowSharedSchedule` | `false` | `true` 则允许白名单 agent 通过 `scope=global` 写全局主日程 |
| `allowTemplateWrites` | `false` | `true` 则允许白名单 agent 通过 `scope=template` 写全局模板 |
| `allowSharedWrites` | `false` | 已废弃：开启它等于同时打开上面两个开关 |
| `timezone` | `Asia/Shanghai` | 日程/事件/时间标签所用时区 |
| `budgetChars` | `1200` | 注入状态块的硬字符预算 |
| `refreshMinutes` | `5` | 时间标签取整粒度（分钟） |
| `emotions.updateEnabled` | `true` | 后台情绪自动更新开关 |
| `emotions.blend` | `0.6` | 情绪混合比（模型:当前） |
| `emotions.minConfidence` | `50` | 模型情绪更新的置信度门槛（0–100） |
| `sleepinessCfg.drainPerReplyChar` | `0.01` | 每回复一个字消耗的困倦感 |
| `sleepinessCfg.idlePerHour` | `2` | 空闲每小时增加的困倦感（0–20） |
| `initialSleepiness` | `0` | 新 agent 的初始困倦值（0–100）；`psyche_state_reset` 也还原到此值 |
| `scheduleTypes` | 7 类默认 | 七类日程每小时困倦速率（睡眠/休息负向恢复，其余正向增加；按 agent 可编辑） |
| `randomEventsEnabled` | `true` | 随机事件总开关 |
| `voiceOutput` | `false` | `true` 则在提示词里按心情/困倦感给出本轮发语音的概率（非常开心、伤心或很累时倾向发更多语音）；给配了 TTS 模型的 agent 用 |

agent 级覆盖（`timezone`/`budgetChars`/`refreshMinutes`/`emotions`/`sleepinessCfg`/`scheduleTypes`/`randomEventsEnabled`/`randomEvents`/`voiceOutput`）只在用 `psyche_config_set scope=agent` 显式设置后才落盘；否则保持「未设置」，读取时回退到上面的全局值，agent 层默认保持干净。

---

## 七、怎么确认它在工作

```bash
npm test                                  # 121 个单元测试
npm run build                             # 类型检查 + 生成 dist/
node scripts/register-smoke.mjs           # 校验注册的钩子与工具
openclaw plugins inspect psyche-flow --runtime --json
```

`inspect` 应显示 `hookNames` 包含 `before_prompt_build` 与 `agent_end`，以及 7 个工具名。

---

## 八、故障排查速查

| 现象 | 处理 |
| --- | --- |
| 没有任何注入、没有工具 | agent 不在白名单：把它的 id 加进 `whitelist`，或设 `allSessions: true` |
| Gateway 起不来，报 `Plugin entry is outside its captured source package` | 你是用 `--link` 装的，改用打包产物安装 |
| 钩子不生效 | `allowPromptInjection` / `allowConversationAccess` 没授权，设为 `true` |
| 设置面板空白 | 装的是旧包：`inspect` 确认 `configSchema` 存在，必要时重装 |
| 改了代码没反应 | 装的是快照：`npm run build && npm pack` 后重装 |
| `scope=global` / `scope=template` 被拒绝 | `allowSharedSchedule` / `allowTemplateWrites` 默认关闭；把对应开关设为 `true` 才允许 agent 写共享状态 |

---

## 九、已知边界

- 困倦感只做软引导（10 档语气），不截断、不阻止输出。
- 白名单只能你改，模型无法通过工具自我提权。
- 共享写入（`scope=global` / `scope=template`）需通过 `allowSharedSchedule` / `allowTemplateWrites` 显式开启，默认关闭。

---

## 许可

MIT，见 [LICENSE](LICENSE)。作者 [aaaLittleCloud](https://github.com/aaaLittleCloud/openclaw-psyche-flow)。
