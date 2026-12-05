# psyche-flow

给 OpenClaw agent 注入「有生命的内心状态」：一份每轮动态更新的情绪分布、困倦感、分类日程与 cron 随机事件，并由模型可调用工具自主维护。

- 情绪分布：8 类情绪（愉悦/悲伤/愤怒/平静/恐惧/厌恶/惊讶/轻蔑）百分比分布且和恒为 1，非平静情绪按各自半衰期回归基线；后台模型每轮输出新分布，与当前状态 6:4 混合（带置信度门槛与防抖）。
- 困倦感：0–100，清醒基线 25；随当前日程类型增减、按回复字数消耗，空闲向基线收敛；注入为 10 档软引导（只影响语气，不截断输出）。
- 分类日程：7 类活动（睡眠/休息/工作/运动/社交/娱乐/其他），进行中的活动会让情绪向对应偏向缓慢漂移。
- cron 随机事件：5 字段 cron（分钟/小时/星期/日期/月份）+ 概率掷骰，支持互斥组、冷却与效果时长。
- 白名单门控：仅白名单 Agent 注入并暴露工具（fail-closed）。

> 说明：人格用 OpenClaw 的 `SOUL.md` 维护；长期记忆交给内置 memory-core，本插件不重复实现。

## 安装

### 方式一：ClawHub（推荐）

```bash
openclaw plugins install psyche-flow
```

### 方式二：npm

```bash
openclaw plugins install npm:psyche-flow
```

### 方式三：源码（GitHub）

```bash
git clone https://github.com/aaaLittleCloud/psyche-flow.git
cd psyche-flow
npm install && npm run build
openclaw plugins install . --link --force --accept-capabilities
```

> 从本地归档安装：`npm pack && openclaw plugins install npm-pack:./psyche-flow-0.1.0.tgz --force --accept-capabilities`

## 配置

注入与情绪更新依赖两个钩子，OpenClaw 默认不授权，必须显式打开：

```json5
// openclaw.json（用 `openclaw config patch` 或手写均可）
{
  "plugins": {
    "entries": {
      "psyche-flow": {
        "enabled": true,
        "hooks": {
          "allowPromptInjection": true,   // 允许向 prompt 注入状态块（before_prompt_build）
          "allowConversationAccess": true // 允许读取对话内容（agent_end 情绪更新）
        },
        "config": {
          "whitelist": ["main"],       // 或 "allSessions": true 对全部会话生效
          "defaultAgentId": "main",
          "timezone": "Asia/Shanghai",
          "budgetChars": 1200          // 注入块硬字符预算 200–4000
        }
      }
    }
  }
}
```

写完后插件热生效，无需重启网关；用 `openclaw plugins inspect psyche-flow --runtime` 确认 `hookNames` 已包含 `before_prompt_build` 与 `agent_end`。

## 模型工具

安装并授权后，模型会自动获得以下工具（也可在对话里直接让 agent 使用）：

| 工具 | 作用 |
|---|---|
| `psyche_schedule_set` / `psyche_schedule_query` | 维护/查询分类日程（支持每周循环与单次日期） |
| `psyche_event_set` / `psyche_event_query` | 维护/查询 cron 随机事件（互斥组、冷却、情绪/困倦增减） |
| `psyche_config_set` / `psyche_config_query` | 修改/查看安全配置（时区、预算、情绪更新、困倦、随机事件） |

白名单只能在 `openclaw.json` 中由你修改，模型工具不可改。

## 常用配置项

| 字段 | 默认 | 说明 |
|---|---|---|
| `whitelist` | `[]` | 生效的 agent id（最多 10 个） |
| `allSessions` | `false` | `true` 则对所有会话生效，忽略白名单 |
| `timezone` | `Asia/Shanghai` | 日程/事件/时间标签所用时区 |
| `budgetChars` | `1200` | 注入状态块的硬字符预算 |
| `emotions.updateEnabled` | `true` | 是否开启后台情绪自动更新 |
| `emotions.blend` | `0.6` | 情绪混合比（模型:当前） |
| `emotions.minConfidence` | `50` | 模型情绪更新的置信度门槛（0–100） |
| `sleepinessCfg.drainPerReplyChar` | `0.01` | 每回复一个字消耗的困倦感 |
| `randomEventsEnabled` | `true` | 随机事件总开关 |

## 开发

```bash
npm install
npm run build      # tsc -> dist/
npm test           # 80 个单测
node scripts/register-smoke.mjs   # 校验 register() 注册的钩子与工具
```

许可：MIT · 作者 [aaaLittleCloud](https://github.com/aaaLittleCloud)
