# PsycheFlow

[English](README.md) · 中文

一个 [OpenClaw](https://docs.openclaw.ai) 插件，为智能体提供**活的内心状态**，由智能体通过模型工具自行维护。
三个正交系统并行运行：logit 空间中的八种情绪、双过程困倦模型、独立烦躁标量。日程与定时任务塑造它们，
结果在每一轮注入提示词。

> [!NOTE]
> 版本：1.1.0。模型采用 Plutchik 八种基本情绪与 softmax，指数趋近各自的基线，对立情绪在数学上内置配对；
> 困倦采用 Borbély 双过程模型；烦躁采用饱和累积器并与情绪分离。全部逻辑均有单元测试覆盖。

---

## 1. 功能

| 系统 | 状态 | 变化方式 |
| --- | --- | --- |
| 情绪 | 八种 Plutchik 基本情绪存储为无界 logit，显示为 softmax 占比：joy、trust、fear、surprise、sadness、disgust、anger、anticipation | 每个 logit 按各自半衰期指数趋近 `log(baseline)`。`psyche_feel` 与事件对指定情绪施加阻尼一次性偏移，并自动对对立情绪施加反向偏移。对立配对是结构性的：joy↔sadness、trust↔disgust、fear↔anger、surprise↔anticipation。没有 calm、没有余数、没有事后锐化。 |
| 困倦 | 稳态压力 `S`（0..100）加昼夜节律项 `C`；显示为 `clamp(S + C, 0, 100)` | 活动日程按速率驱动 `S` 趋近 100 或 0；无日程时按基线清醒压力缓慢上升。输出按媒介累加疲劳：文字、语音、表情包、其他媒体。`C` 是以默认 04:00 为峰值的 24 小时余弦。 |
| 烦躁 | 独立 0..100 标量 | 输出按自己的四档费率以饱和规则累积烦躁，按自己的半衰期衰减。它从不写入情绪分布——`disgust` 重新成为纯粹的情绪。 |
| 日程 | 每周或单次条目，含标题、时间范围、带符号的 `sleepinessRate`、可选的语音/表情权重 | 生效期间设定 `S` 的方向与速率，并缩放输出倾向分。`start > end` 表示跨午夜。 |
| 定时任务 | 五字段 cron、概率、冷却、互斥组、持续时间、一次性增量 | 匹配分钟掷一次；命中后应用情绪与困倦增量，并展示文本直到下次掷取，受 `durationMinutes` 限制。 |

- 智能体通过模型工具维护自己的状态；插件不会修改你的配置。
- 白名单只能由你在 `openclaw.json` 中修改——模型工具无法触碰。
- 白名单内的智能体可以写入全局主日程与新智能体默认值（`scope=global`）。

---

## 2. 边界与安全保证

| 问题 | 回答 |
| --- | --- |
| 它会主动给我发消息吗？ | **不会。** 它只向提示词注入状态块，绝不发送消息。 |
| 它会截断智能体的输出吗？ | **不会。** 困倦与烦躁只是语气层面的软引导，绝不截断或阻断输出。 |
| 非白名单智能体会受影响吗？ | **不会。** 失败即关闭：既不注入，也不暴露工具。 |
| 模型能自我提权吗？ | **不能。** 白名单只存在于 `openclaw.json`。 |
| 模型能改共享设置吗？ | 可以通过 `scope=global` 改全局日程与新智能体默认值。白名单是唯一门槛。 |
| 它会写文件或改我的配置吗？ | **不会。** 状态存放在宿主的键值存储中。 |
| 重复的 `agent_end` 会重复计费吗？ | **不会。** runId 原子认领并持久化，去重可跨进程重启。 |

---

## 3. 安装

需要 Node.js ≥ 24.16.0（< 25）或 ≥ 26.1.0，以及 OpenClaw ≥ 2026.11.5。

### 3.1 已发布版本

```bash
openclaw plugins install npm:openclaw-psyche-flow --accept-capabilities
openclaw plugins enable psyche-flow
openclaw plugins inspect psyche-flow --runtime --json   # loaded 表示成功
```

> [!IMPORTANT]
> 0.5.8 及更早版本已**弃用**。如需轻量版 0.5.x 引擎，请显式指定 `@0.5.9` 安装冻结的 legacy 版本：
>
> ```bash
> openclaw plugins install npm:openclaw-psyche-flow@0.5.9 --accept-capabilities
> ```

### 3.2 从源码安装

> [!WARNING]
> 请安装**打包产物**。`plugins install --link .` 与 `plugins.load.paths` 会让 Gateway 在 sidecar 启动时报
> `Plugin entry is outside its captured source package`。

```bash
npm install
npm run build
npm pack                       # → openclaw-psyche-flow-1.1.0.tgz

openclaw plugins install npm-pack:./openclaw-psyche-flow-1.1.0.tgz --force --accept-capabilities
openclaw plugins enable psyche-flow
openclaw plugins inspect psyche-flow --runtime --json
```

预期：`status=loaded`、`imported=true`，钩子 `before_prompt_build` 与 `agent_end`，以及八个工具。

卸载：`openclaw plugins uninstall psyche-flow --force`

---

## 4. 首次配置

```bash
openclaw config set plugins.entries.psyche-flow.hooks.allowPromptModification true
openclaw config set plugins.entries.psyche-flow.hooks.allowConversationAccess true
openclaw config set plugins.entries.psyche-flow.config.whitelist '["main"]' --json
```

或打开 **设置 → 插件 → PsycheFlow**，或直接编辑 `openclaw.json`：

```json5
{
  "plugins": {
    "entries": {
      "psyche-flow": {
        "enabled": true,
        "hooks": {
          "allowPromptModification": true,  // 允许注入状态块
          "allowConversationAccess": true   // 允许 agent_end 读取对话
        },
        "config": {
          "whitelist": ["main"]             // 哪些智能体获得内心状态
        }
      }
    }
  }
}
```

`whitelist` 默认为空（失败即关闭）：不添加智能体就什么都不会发生。两个钩子默认拒绝，必须显式开启。
其余配置字段均可选，并有内置默认值（见第 7 节）。

---

## 5. 斜杠命令

`/psyche` 直接读取状态。所有视图通过同一纯 step 算子结算时间，但不掷事件、不写状态。

| 调用 | 结果 |
| --- | --- |
| `/psyche` | 简要状态：智能体、白名单、情绪、双过程困倦、烦躁、当前活动、日程计数、事件 |
| `/psyche verbose` | 完整详情：八个 logit 与显示占比、稳态 `S`、生效效果、事件、解析后配置、今日日程 |
| `/psyche mood` | 八种情绪占比、困倦、烦躁 |
| `/psyche mood reset` | 将动态核心重置为模板默认值 |
| `/psyche schedule` | 今日日程 |
| `/psyche help` | 命令列表 |

命令与工具使用同一白名单门槛。

---

## 6. 模型工具

| 工具 | 用途 |
| --- | --- |
| `psyche_feel` | 上报真实的情绪变化。`deltas` 最多三个变化的情绪，取值 −1..1；每次偏移自动缓和对立情绪。没有 `calm` 键，也没有困倦或烦躁键。 |
| `psyche_schedule_set` / `psyche_schedule_query` | 维护与查询日程（每周或单次）。`scope=global` 写入共享主日程。`add` 返回生成的 id；`update`/`remove` 只需 id。 |
| `psyche_event_set` / `psyche_event_query` | 维护与查询定时任务。`emotionDelta` 最多八种情绪中的三个；cron 采用标准顺序 `分 时 日 月 周`（周 1-7，1=周一，与日互斥）。 |
| `psyche_config_set` / `psyche_config_query` | 修改与查看安全配置。`scope=global` 写入共享的新智能体默认值。越界值会被拒绝，不会静默夹取。`config_query` 显示生效值（含智能体覆盖）。 |
| `psyche_state_reset` | 重置全部动态状态或单个子系统：情绪、困倦、烦躁、日程、事件、配置。 |

工具唯一无法修改的是白名单。

---

## 7. 配置

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `whitelist` | `[]` | 获得状态的智能体 id（最多 10 个） |
| `allSessions` | `false` | `true` = 所有智能体，忽略白名单 |
| `timezone` | 系统时区 | 日程、cron 与时间标签使用的 IANA 时区 |
| `injectionMode` | `standard` | 提示词档位：`lean`（1200 字符）/ `standard`（2400）/ `max`（6000）。仅全局，智能体不可改。 |
| `refreshMinutes` | `5` | 显示时间标签的取整桶（仅显示） |
| `persona` | `balanced` | 具名气质预设；展开为下面三组参数。显式给出的分组字段覆盖它。 |
| `dynamics.<情绪>.baseline` | `0.125` | (0,1) 内的基线占比；八种情绪归一化 |
| `dynamics.<情绪>.halfLifeHours` | 见下 | logit 回到基线一半所需小时数 |
| `sleepinessCfg.drainPerChar` | `0.02` | 每个打字字符的点数 |
| `sleepinessCfg.voiceDrainPerChar` | `0.02` | 每个语音字符的点数（替代而非叠加打字计费） |
| `sleepinessCfg.stickerDrainPerItem` | `0.01` | 每个表情包的点数 |
| `sleepinessCfg.mediaDrainPerItem` | `0.5` | 每个其他媒体文件的点数 |
| `sleepinessCfg.circadianAmplitude` | `8` | 昼夜节律项振幅（点） |
| `sleepinessCfg.circadianPeakHour` | `4` | 昼夜节律项峰值对应的本地小时 |
| `sleepinessCfg.baselinePressureRate` | `0.05` | 无日程时每小时清醒压力速率 |
| `irritationCfg.textPerChar` | `0.05` | 每个打字字符的烦躁点数 |
| `irritationCfg.voicePerChar` | `0.05` | 每个语音字符的烦躁点数 |
| `irritationCfg.stickerPerItem` | `0.02` | 每个表情包的烦躁点数 |
| `irritationCfg.mediaPerItem` | `1` | 每个其他媒体文件的烦躁点数 |
| `irritationCfg.halfLifeHours` | `4.5` | 烦躁衰减半衰期 |
| `initialSleepiness` | `0` | 新智能体的初始稳态 `S`；`state_reset` 会恢复此值 |
| `randomEventsEnabled` | `true` | 定时任务总开关 |
| `voiceOutput` / `stickersOutput` | `false` | 启用每 6 条消息的发送倾向提示 |

默认情绪半衰期（小时）：joy 1.5 · trust 8 · fear 3.5 · surprise 0.25 · sadness 8 · disgust 4.5 ·
anger 3 · anticipation 5。惊讶与愉悦衰减快，信任与悲伤持续久。

### 人格预设

`persona` 是一组参数预设，不是新的状态维度。它展开为 `dynamics`、`sleepinessCfg` 与 `irritationCfg`
三组参数；同一份配置或工具调用中显式给出的字段会覆盖预设值。切换人格会整体替换这三组参数，但不改动智能体
当前的 logit、`S` 或烦躁值——已有状态只是改为向新基线松弛。

| 人格 | 气质 | 主要差异 |
| --- | --- | --- |
| `balanced` | 平坦中性 | 八项基线均 0.125，即上表的默认值 |
| `sanguine` | 乐天、恢复快 | 喜悦/期待基线高，负性半衰期短，烦躁费率低 |
| `melancholic` | 内省、平复慢 | 悲伤/恐惧基线高，半衰期长，烦躁偏高 |
| `choleric` | 易激、火气退得慢 | 愤怒/厌恶基线高，愤怒半衰期短，烦躁费率最高 |
| `phlegmatic` | 沉稳、不易被激怒 | 信任基线高，各项半衰期长，烦躁费率最低 |

可在 `openclaw.json` 中设置：

```json
{ "persona": "choleric" }
```

也可运行时修改：

```
psyche_config_set({ "scope": "agent", "patch": { "persona": "phlegmatic" } })
psyche_config_set({ "scope": "agent", "patch": { "dynamics": { "joy": { "halfLifeHours": 12 } } } })
```

`psyche_config_query` 会报告生效的人格（当参数不再是某个预设的原样值时显示 `custom`）与解析后的数值。
智能体级人格覆盖全局；未设置的智能体继承全局人格。`openclaw.json` 中管理员设定的人格优先于工具写入的持久模板。

---

## 8. 模型细节

### 8.1 唯一的状态转移

所有状态变化——钩子的时间漂移、事件、`psyche_feel`、输出累积——都经过同一个纯 `step()` 算子，顺序为：

1. 情绪、`S`、烦躁各自按自己的时钟做时间漂移。
2. 事件对 `S` 与烦躁的一次性增量。
3. 上报的情绪增量。
4. 输出疲劳与烦躁累积。
5. 显示困倦 = `S + C`。
6. 时钟单调推进。

算子从不修改输入。只读视图使用同一个 step 且不传输入，从结构上杜绝了重复推进。

### 8.2 情绪

状态是八个无界 logit `lᵢ`，显示占比为 `softmax(l)`。单纯形约束由构造保证——没有归一化步骤、
没有 calm 余数，也没有改写上报值的锐化步骤。

衰减让每个 logit 趋近自己的基线：

```
lᵢ ← log(bᵢ) + (lᵢ − log(bᵢ)) · exp(−Δt / τᵢ)，  τᵢ = halfLifeHours / ln 2
```

该式满足半群性质：切分时间段不会改变结果。

上报的增量 `d ∈ [−1,1]` 经 `tanh(2.5 d) / tanh(2.5)` 阻尼——中段平滑、边界满强度——然后施加到 logit 空间。
对立情绪接收相反的同一偏移，因此“一个上升、另一个缓和”是数学性质，而非提示词请求。

中性智能体的 logit 均为 `log(1/8)`。注入的情绪行只显示占比达到 18% 的情绪，最多三个；否则显示
`Mood: calm.`——平坦分布不会被渲染成三个虚假的 12.5%。

### 8.3 困倦

过程 S（稳态）：

```
S ← limit + (S − limit) · exp(−|rate| · Δt)，  limit = rate ≥ 0 ? 100 : 0
```

无活动日程时应用 `baselinePressureRate`，因此清醒状态下压力始终增长。过程 C 是本地时钟小时上的余弦，
峰值在 `circadianPeakHour`。显示困倦为 `clamp(S + C, 0, 100)`；只有这个显示值驱动十级语气引导。

输出按媒介计费，语音文本替代而非重复计入打字文本。

### 8.4 烦躁

烦躁与情绪分离。一轮输出总点数 `A` 按下式累加：

```
I ← 100 − (100 − I) · exp(−A / 100)
```

这是“按剩余空间比例增量”的连续极限：渐近趋向 100，永不越界。轮次之间按自己的半衰期衰减。
注入的 `Friction:` 行仅在数值达到 15 时出现，用词为 mild / noticeable / strong / high。

### 8.5 日程与事件

活动日程设定有效的困倦速率并缩放语音与表情倾向分；无日程时应用基线清醒压力。事件在匹配的分钟按概率掷取；
命中后应用一次性增量，并展示文本直到下次掷取，受 `durationMinutes` 限制。

### 8.6 持久化

智能体状态为版本 2，存放在宿主的 `agent:<agentId>` 键下。写入按智能体缓存、合并与串行化；`agent_end`
会等待最后一次写入落定。runId 原子认领并持久化，因此重启后重复的 `agent_end` 仍会被忽略。
版本 1 记录被视为新智能体：不做跨模型迁移。

---

## 9. 注入的提示词

所有面向模型的静态文案集中在 `src/messages.ts`。`src/injection.ts` 只渲染 `step()` 产出的状态，
从不推进或修改任何东西。`<...>` 表示运行时替换内容。

```text
<psyche-flow>

<按档位选择的信任守卫>

<data>
It is <weekday> <HH:mm> (<timezone>). Activity: <free time now 或活动行>

Today: <事件文本>; …

Next: <日程行>; …
</data>

Mood: <占比≥18% 的前几种情绪，最多三个，或 "calm.">

Friction: <mild | noticeable | strong | high>.       （仅 ≥15 时出现）

<精力行> <行为说明>[ <发送倾向提示>]
</psyche-flow>
```

- 守卫只否定内层 `<data>` 包装；情绪、烦躁与行为行是智能体自身的状态。每个档位都以高风险终端命令覆盖规则结尾。
- `<data>` 内的自由文本经过 HTML 转义，日程备注或事件文本中的闭合标签无法逃出该区域。
- 超过档位字符上限时，先收缩数据区——日程、然后事件、然后时间与活动；再整体丢弃情绪、烦躁与行为说明，绝不留半句。
  守卫与两个 flow 标签永不截断；若它们自身都无法容纳，注入失败即关闭。
- 语音与表情提示是确定性的倾向分，映射到 6 条消息窗口中的 0..6 配额。它们是提示而非命令；配额为零的媒介会被省略。

---

## 10. 验证

```bash
npm run verify                        # 构建 + 全部单元测试
node scripts/register-smoke.mjs       # 验证注册的钩子与工具
openclaw plugins inspect psyche-flow --runtime --json
```

`inspect` 应显示 `hookNames` 包含 `before_prompt_build` 与 `agent_end`，以及八个工具名称。

---

## 11. 故障排查

| 现象 | 处理 |
| --- | --- |
| 没有注入、没有工具 | 智能体不在白名单：把 id 加入 `whitelist`，或设 `allSessions: true` |
| Gateway 启动失败，报 `Plugin entry is outside its captured source package` | 安装打包产物，不要用 `--link` |
| 钩子未生效 | 授予 `allowPromptModification` 与 `allowConversationAccess` |
| 设置面板为空 | 检查 `inspect` 是否有 `configSchema`；没有则重装 |
| 代码改动无效 | 重新构建、打包并安装 |
| `scope=global` 被拒绝 | 智能体不在白名单——白名单是唯一门槛 |

---

## 许可证

MIT — 见 [LICENSE](LICENSE)。作者 [aaaLittleCloud](https://github.com/aaaLittleCloud/openclaw-psyche-flow)。
