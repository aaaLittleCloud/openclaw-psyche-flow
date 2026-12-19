# PsycheFlow

[English](README.md) · 中文

一个 [OpenClaw](https://docs.openclaw.ai) 插件，为智能体提供**活的内心状态**，由智能体通过模型工具自行维护。
科学模型是零依赖内核；桥接层是外部输入进入内核的唯一通道；渲染层只消费内核产出的冻结快照。
宿主层不存在第二套数学。

> [!NOTE]
> 版本：2.0.0，状态结构 v4。情绪是 Russell 效价–唤醒几何上的八个独立 Plutchik 强度（sigmoid，各在 (0,1)，可共存），
> 采用双相衰减与平滑的轮环耦合核。困倦采用 Borbély/Daan 双过程模型。心境漂移按 Jangraw 等人 2023 年的研究取线性。
> 人格采用 Big Five，而非四体液。所有模型状态变化都经过唯一的 `advance()` 门面，每轮只执行一次内核 `step()`。
> 0.5.x 引擎仍作为轻量替代保留（`openclaw-psyche-flow@0.5.9`）；0.5.8 及更早版本已弃用。

---

## 1. 功能

| 层 | 状态 | 变化方式 |
| --- | --- | --- |
| 科学内核（`src/core/**`） | `CoreState`：情绪 logit 与慢相、稳态压力 `S`、烦躁、心境漂移、四个单调时钟 | 纯函数 `step(state, now, cfg, events)`。不 import 宿主，也不知道 hook、工具、cron 或 OpenClaw。 |
| 桥接层（`src/bridge/**`） | `BridgeRuntimeState`：昼夜相位偏移、重复报告计数、**按对象存储的关系状态** | 把每个外部 `PsycheInput` 翻译为一组 `CoreEvent[]`，执行四个门控，然后只跑一次 `step()`。关系只在这里存在，内核不认识"人"。 |
| 宿主 / 渲染 | `AgentState` v4 = 持久化的内核状态 + 桥接运行时 + 日程/事件/覆盖配置 | 只从冻结的 `BridgeOutput` 渲染；不从 logit 重算强度，也不自行调用 `step()`。 |

三个正交系统并行运行：

| 系统 | 状态 | 科学依据 |
| --- | --- | --- |
| 情绪 | 八种独立强度：joy、trust、fear、surprise、sadness、disgust、anger、anticipation | Plutchik 轮环 + Russell 情绪环（Barrett & Russell 1998）；正负情感可共存（Watson & Tellegen 1985）。无 softmax、不要求和为 1、无 `calm` 余数。 |
| 困倦 | 稳态压力 `S`（floor..ceiling）加昼夜觉醒项 `C`；显示为 `clamp(S − C + masking, floor, ceiling)` | Daan、Beersma 与 Borbély 1984：τw=18.2 h，τs=4.2 h。过程 C 默认 17:00 达峰，因此困倦在约 05:00 最低。 |
| 烦躁 | 0..100 的独立标量 | 工程累积器，用于表达输出成本压力。它从不写入情绪分布——`disgust` 重新是纯粹的情绪。 |

- 智能体通过模型工具维护自己的状态；插件不会修改你的配置。
- 白名单只能由你在 `openclaw.json` 中修改——模型工具无法触碰。
- 白名单内的智能体可以写入全局主日程与新智能体默认值（`scope=global`）。

---

## 2. 边界与安全保证

| 问题 | 回答 |
| --- | --- |
| 它会主动给我发消息吗？ | **不会。** 它只向提示词注入状态块，绝不发送消息。 |
| 它会截断智能体的输出吗？ | **不会。** 困倦、烦躁与调节只是软引导，绝不截断或阻断输出。 |
| 非白名单智能体会受影响吗？ | **不会。** 失败即关闭：既不注入，也不暴露工具。 |
| 模型能自我提权吗？ | **不能。** 白名单只存在于 `openclaw.json`。 |
| 模型能改共享设置吗？ | 可以通过 `scope=global` 改全局日程与新智能体默认值。白名单是唯一门槛。 |
| 模型能直接写核心状态吗？ | **不能。** 直接状态写入已移除。`psyche_feel` 与命中的 cron 事件提交情绪增量；输出计数经 `output` 输入回流。 |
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
npm pack                       # → openclaw-psyche-flow-2.0.0.tgz

openclaw plugins install npm-pack:./openclaw-psyche-flow-2.0.0.tgz --force --accept-capabilities
openclaw plugins enable psyche-flow
openclaw plugins inspect psyche-flow --runtime --json
```

预期：`status=loaded`、`imported=true`，钩子 `before_prompt_build` 与 `agent_end`，以及九个工具。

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

`/psyche` 通过与钩子相同的门面读取状态，但不掷事件，也不持久化只读快照。

| 调用 | 结果 |
| --- | --- |
| `/psyche` | 简要状态：智能体、白名单、情绪、双过程困倦、烦躁、当前活动、日程计数、事件 |
| `/psyche verbose` | 完整详情：八种强度、logit 与慢相、稳态 `S`、桥接运行时、事件、解析后配置、今日日程 |
| `/psyche mood` | 八种情绪强度、困倦、烦躁 |
| `/psyche mood reset` | 将动态核心重置为模板默认值 |
| `/psyche schedule` | 今日日程 |
| `/psyche help` | 命令列表 |

命令与工具使用同一白名单门槛。

---

## 6. 模型工具

| 工具 | 用途 |
| --- | --- |
| `psyche_feel` | 上报真实的情绪变化。`deltas` 最多三个变化的情绪，取值 −1..1。它经门面提交 `affectDelta`；轮环耦合会缓释对立情绪并抬升邻近情绪。没有 `calm`、困倦或烦躁键。 |
| `psyche_schedule_set` / `psyche_schedule_query` | 维护与查询日程（每周或单次）。新增时必须给 `title/start/end/kind` 以及 `weekday/date` 二选一；可选 `intensity`（0..1）；更新/删除只需 `id`。`scope=global` 写入共享主日程。`kind` 是**可观察的活动类型**（`sleep`/`rest`/`work`/`exercise`/`meal`/`social`/`light`/`screen`），不是让模型编造的生理速率：`sleep` 显式切换到睡眠模式；清醒时所有活动都按 τw 累积压力，费力的工作/运动缩短 τw、安静休息延长 τw（`intensity` 缩放），**清醒期压力只会上升、不会下降**；`meal`/`social`/`exercise`/`light` 在开始时还作为昼夜授时线索。`voiceGain`/`stickerGain` 只影响渲染。 |
| `psyche_event_set` / `psyche_event_query` | 维护与查询定时任务。`emotionDelta` 最多三个 Plutchik id，转成 `affectDelta`；`sleepinessDelta` 是有符号稳态剂量——正值加压、负值缓解。查询会显示 `cooldownDays` 与 `exclusiveGroup`。cron 顺序为 `分 时 日 月 周`（周 1-7，1=周一，与日互斥）。 |
| `psyche_config_set` / `psyche_config_query` | 修改与查看安全配置。`scope=global` 写入共享的新智能体默认值。未知字段、非有限数字与直接状态写入会被拒绝；模型数值的声明范围由内核净化器处理。`config_query` 显示生效的 Big Five、CoreConfig 与费率。 |
| `psyche_state_reset` | 重置全部动态状态或单个子系统：情绪、困倦、烦躁、日程、事件、配置。 |
| `psyche_relation` | 声明/查询/移除会话对象，并上报关系事件。`define` 提供 `partnerId` 与可选 `label`、`model`、`anxiety`、`avoidance`；`event` 提供 `partnerId` 与 `support` / `presence` / `conflict` / `rejection` / `disclosure` / `affection`；`select` 切换当前对象，`query` 列出，`remove` 遗忘。关系只改变表达风格与合法内核脉冲，不做文本推断。详见 §8.2.1。 |

工具唯一无法修改的是白名单。

---

## 7. 配置

### 7.1 宿主字段

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `whitelist` | `[]` | 获得状态的智能体 id（最多 10 个） |
| `allSessions` | `false` | `true` = 所有智能体，忽略白名单 |
| `timezone` | 系统时区 | 日程、cron、PRC 小时与时间标签使用的 IANA 时区 |
| `injectionMode` | `standard` | 提示词档位：`lean`（1200 字符）/ `standard`（2400）/ `max`（6000）。仅全局。 |
| `refreshMinutes` | `5` | 显示时间标签的取整桶（仅显示） |
| `initialSleepiness` | `0` | 新智能体的初始稳态 `S`；`state_reset` 会恢复此值 |
| `randomEventsEnabled` | `true` | 定时任务总开关 |
| `voiceOutput` / `stickersOutput` | `false` | 启用每 6 条消息的发送倾向提示 |

### 7.2 科学内核字段

旧名 `persona`、`affectCfg`、`sleepinessCfg` 与 `irritationCfg` 在宿主边界被重命名，且不再是合法的配置补丁键。

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `personality` | `balanced` | Big Five 档案名，或含全部五维的 −1..1 对象（完整名称或短键 `O/C/E/A/N`）。`balanced` 是全零中性基准；换档案/向量会重新推导情绪基线、affect 动力学与摩擦参数。 |
| `dynamics.<情绪>.baseline` | 见下 | (0,1) 内的静息强度；各情绪独立，不归一化 |
| `dynamics.<情绪>.halfLifeHours` | 见下 | 慢半衰期；同时缩放快慢两相 |
| `affect.coupling` | `0.6` | 轮环核 `cos(θᵢ−θⱼ)` 的非对角缩放；0 = 独立，1 = 完整轮环 |
| `affect.fastWeight` | `0.72` | 脉冲进入快相的比例 |
| `affect.fastRatio` / `slowRatio` | `0.18` / `3.5` | 直接半衰期倍数；快相 < 1 < 慢相 |
| `affect.gain` | `1.2` | 每个完全阻尼脉冲的 logit 偏移；**不**控制心境投影 |
| `affect.dampK` | `2.5` | `tanh` 阻尼系数 |
| `affect.driftPerHour` | ≈`1.134` | 安静状态下每小时的线性心境下降斜率（Jangraw 2023） |
| `affect.moodRecovery` | `0.18` | 有符号效价驱动对心境漂移的拉回强度 |
| `affect.driftGain` | `1.2` | 心境漂移投影到效价的读出增益，独立于 `gain` |
| `sleep.ceiling` / `floor` | `100` / `0` | 稳态渐近值 |
| `sleep.tauWake` / `tauSleep` | `18.2` / `4.2` | Daan/Beersma/Borbély 时间常数（小时） |
| `sleep.circadianAmplitude` | `8` | 觉醒振幅（点数） |
| `sleep.alertPeakHour` | `17` | 昼夜**觉醒**峰值的本地小时；困倦在 12 小时后最低 |
| `sleep.fatigueRates.*` | 文字/语音 `0.02`，表情 `0.01`，媒体 `0.5` | 每单位输出加入 `S` 的点数 |
| `friction.halfLifeHours` | `4.5` | 烦躁衰减半衰期 |
| `friction.saturationScale` | `100` | 饱和尺度（点） |
| `friction.rates.*` | 文字/语音 `0.05`，表情 `0.02`，媒体 `1` | 每单位输出的烦躁点数 |

默认基线：joy .14 · trust .16 · fear .10 · surprise .12 · sadness .10 · disgust .09 · anger .09 · anticipation .13。

默认半衰期（小时）：surprise 0.20 · fear 0.50 · disgust 0.60 · anger 1.20 · joy 1.50 · anticipation 3.00 · trust 6.00 · sadness 8.00。
其**顺序**依据 Scherer & Wallbott 1994 与 Verduyn 2009；绝对小时数按对话时钟放大。

### 7.3 人格

`personality` 是一组参数预设，不是新的状态维度，也不是人格“类型”。可给档案名或含全部五维的 Big Five 对象（完整名称或短键 `O/C/E/A/N`）；缺维度会被拒绝。设置后会重新推导情绪基线、affect 动力学与摩擦参数，同一补丁中的显式分组字段会覆盖这些推导值。`balanced` 是全零中性基准，查询显示全零属正常。
切换时不会改动当前 logit、慢相、`S` 或烦躁值——已有状态只是改为向新基线松弛。

| 档案 | O | C | E | A | N | 特征 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `balanced` | 0 | 0 | 0 | 0 | 0 | 中性参考 |
| `resilient` | .3 | .7 | .5 | .4 | −.8 | 正向、不易失稳 |
| `reactive` | .2 | −.4 | .3 | −.3 | .9 | 负性反应强 |
| `steady` | −.2 | .8 | .1 | .6 | −.4 | 稳定、低波动 |
| `sensitive` | .8 | −.2 | −.3 | .7 | .6 | 开放、情感敏感 |

```json
{ "personality": "reactive" }
```

```
psyche_config_set({ "scope": "agent", "patch": { "personality": "reactive" } })
psyche_config_set({ "scope": "agent", "patch": { "affect": { "gain": 1.5 } } })
```

方向性映射：Extraversion 抬高正性基线，Neuroticism 抬高负性基线并减慢恢复，Agreeableness 轻微偏置 trust/anger。
睡眠时间常数是物种典型值，**不**随人格重参数化。具体系数是工程标定，已在 `src/core/config.ts` 中与经验方向明确区分。

---

## 8. 架构与模型细节

### 8.0 证据纪律——结构锚定，系数标定

本插件的**每一个机制**都用有心理学或统计学构念依据的形式来表达。这里区分两件事，绝不混为一谈：

1. **结构锚定**——机制的数学**形式**遵循某个具名构念（指数生存律、自发恢复曲线、竞争风险抽样、
   活动依赖的稳态速率调节、注意带宽上限）。这才是科学主张。
2. **系数标定**——形式里的每个数字（时间常数、增益、权重、上限、−1..1 速率尺度）都是工程选择；
   有些构念还只是跨尺度类比（把实验室的分钟/小时复用到对话时钟）。它们在源码中标为 🔴/🟡，
   只有 🟢 表示文献支持的方向或常数。人格可以合理地移动许多系数——那是被建模的个体差异，不是违规。

| 构念 | 位置 | 文献锚点 | 标定部分 |
| --- | --- | --- | --- |
| 情绪几何 + 双相衰减 | `src/core/**` | Plutchik/Russell；Verduyn 2009 起落 | 半衰期、耦合、增益 |
| 双过程睡眠 | `src/core/**` | Daan/Beersma/Borbély 1984（τw=18.2h, τs=4.2h） | 振幅、时钟 |
| 线性 mood drift | `src/core/**` | Jangraw 等 2023 | 斜率外推到小时 |
| EMA vs 峰终编码 | `src/bridge/**` | Stone & Shiffman 1994；Kahneman 2000（仅 peak/end 编码） | 回顾降权；把回顾注入当下是工程近似 |
| 重复报告去重 | `src/bridge/**` | 无（I/O 卫生规则，非情绪习惯化） | ρ、2h 窗口 |
| 评价重评（先行门控） | `src/core/**` | Gross 1998/2002（先行关注策略） | 衰减强度 0..1 |
| PRC + masking | `src/bridge/**` | Khalsa 2003；Aschoff 1960；Mrosovsky & Hattar 2003 | 幅度、授时权重；nadir 随相位移动 |
| 离散时间危险率 | `src/events.ts` | 离散生存分析（Jenkins 2005；Cox 1972） | `probability`←h 映射 |
| 习惯化自发恢复 | `src/events.ts` | Thompson & Spencer 1966 | τ = `cooldownDays` |
| 竞争风险 / 偏置竞争 | `src/events.ts` | cause-specific hazard；Desimone & Duncan 1995；Luce 1959 | 组内危险分配 |
| 活动依赖的睡眠稳态 | `src/bridge/activity.ts` | Daan/Beersma/Borbély 1984（清醒期统一 τw 上升）；Tononi & Cirelli 2003（SHY，机制解释）；Vyazovskiy 等 2011 | τw 倍率（按活动类型）、0..1 强度；不注入第二个剂量 |
| 报告带宽上限 | `src/bridge/**` | 无（纯 I/O 限制，非工作记忆容量） | 上限 = 3 |
| 关系类型四模型 | `src/bridge/relation.ts` | Fiske 1992（跨文化与实验支持） | 标签→模型映射 |
| 依恋双维度 | `src/bridge/relation.ts` | Brennan/Clark/Shaver 1998（ECR 因子分析）；Bartholomew & Horowitz 1991（关系特异性） | 0..1 归一化、焦虑增益 |
| 自我披露与亲密 | `src/bridge/relation.ts` | Altman & Taylor 1973；Collins & Miller 1994（元分析：双向强化） | 亲密度增量、隐式衰减 |
| 社会支持双通道 | `src/bridge/relation.ts` | Cohen & Wills 1985（功能性=交互项，结构性=主效应） | 缓冲上限、主效应幅度 |
| 社会排斥与威胁 | `src/bridge/relation.ts` | Eisenberger 等 2003（相关，虚拟游戏） | 脉冲幅度、增益 |
| 表达抑制 / 包容语言 | `src/messages.ts` | Gross & John 2003；Butler 等 2003；Fitzsimons & Kay 2004；Karan 等 2019 | 阈值、措辞强度 |

阅读规则：

- 三处 "top-3" 上限（`psyche_feel` 增量、事件 `emotionDelta`、`ATTENTIONAL_FOCUS_CAPACITY`）是给聊天模型的
  输入带宽限制，**不是**工作记忆容量，也**不是**"人一次最多有三种情绪"的主张。内核并行保留八个独立强度。
- 随机事件只决定**是否/何时**产生输入；一旦产生，输入就与其他输入走同一条桥接/内核路径。
  任何调度旋钮都不会重新定义内核数学。
- 把分钟级实验效应复用于小时级时，明确标为跨尺度类比，而非实测人体常数。
- **关系机制的文献全部来自人类被试。** 借用其结构与方向是设计先验，**不**声称模型拥有依恋系统、社会痛或主观亲密体验；所有系数都是工程标定。
  刻意不实现语言风格匹配：Niederhoffer & Pennebaker 2002 发现它与互动质量评分无关，是协调而非亲密的指标。

### 8.1 每轮唯一一次状态转移

```
宿主轮次 → PsycheInput[] → adapt() → 一次 core.step() → 冻结的 BridgeOutput → 渲染
```

`advance()` 是宿主唯一可调用的状态转移。它把当前日程槽位的 `ActivityPlan` 翻译为合法输入（睡眠模式、开始时的授时线索），
执行四个门控、把重评作为先行门控传入内核、在配置**副本**上平移昼夜峰值并按清醒活动调节 τwake、
抑制睡眠段的双重恢复、只跑一次 `step()`，加入仅用于显示的 masking，然后冻结快照。
`before_prompt_build`、`agent_end`、`/psyche` 与工具都使用它；钩子不直接调用 `step()`。

### 8.2 输入契约（`PsycheInput`）

| 类型 | 载荷 | 科学角色 |
| --- | --- | --- |
| `affectDelta` | 离散 Plutchik 增量 + `source` | `psyche_feel` 与 cron 增量的无损路径，绕过 Russell 投影。 |
| `affect` | 瞬时 `valence`、`arousal`、可选 `labels` | 事件取样式 EMA（Stone & Shiffman 1994）。坐标为主，标签只限制投影范围。 |
| `retrospective` | `peak`、`end`、`window`、`valence` | 峰终定律（Kahneman 2000）只支撑按 `(peak+end)/2` 编码、丢掉时长；把该回顾值作弱化冲击注入当下是工程近似。 |
| `zeitgeber` | `light` / `exercise` / `meal` / `social`，强度 | 仅含能夹带节律的线索；相位与 masking（警觉）是两条独立通道。 |
| `sleepState` | `asleep` / `awake` | 睡眠-觉醒行为状态（节律的产物，不是授时因子），选择过程 S 的模式。 |
| `dose` | 有符号 `sleep`（正值加压、负值向基线缓解）/ 非负 `friction` 点数 | 一次性稳态或烦躁输入；睡眠段的负向缓解被抑制，避免与 τs 双重计算。 |
| `output` | `runId`、文字/语音/表情/媒体计数 | 输出回流的唯一状态闭合通道，不携带任何语义内容。 |
| `regulation` | `reappraisal` / `suppression`、`strength` | `reappraisal` 是先行门控，衰减本轮冲动（进内核）；`suppression` 是反应聚焦，只改表达。 |
| `relationDefine` | `partnerId`、`label`、`model`、ECR `anxiety` / `avoidance` | 声明或更新一个对象的关系状态；只写桥接层，不直接产生内核脉冲。 |
| `relationEvent` | `partnerId`、六类事件、可选 `intensity` | 上报真实发生的关系事件；翻译为合法内核脉冲或缓冲因子。 |
| `relationSelect` / `relationRemove` | `partnerId` | 切换当前对象 / 遗忘一个对象及其历史。 |

这里刻意**没有**“文本→情绪”推断。这是产品边界，而非关于可预测性的经验主张：宿主不得从对话内容编造增量。
情绪变化只能通过 `psyche_feel` 显式上报，或由配置的 cron 事件提供。

`adapt()` 中的四个门控：

1. **事件归一** —— 区分瞬时报告与回顾报告；后者只取峰终均值，注入为弱化冲击是工程近似。
2. **重复报告去重**（非情绪习惯化）—— 2 小时内重复上报同一情绪按 `ρ^(n−1)` 折扣，ρ=0.6；一轮上报多种情绪则免减。
   这是 I/O 卫生规则，不对人的情绪习惯化方向作任何声称。系数是工程标定。
3. **时间双通道** —— zeitgeber 通过 PRC 移动昼夜相位，交叉点是**内源**核心体温最低点：它随累计相位一起移动（初值约 05:00），
   最低点前延迟、之后提前。权重为光照 1、运动 .6、进餐 .3、社交 .2；累计偏移限制在 ±4 小时。光照/运动/进餐还会对显示困倦施加最多 8 点的即时负向 masking。
   该通道从不写 `S`，从而保留内核的半群律。线索只在槽位**开始时**触发一次，避免每轮累加把相位推到上限。
   睡眠/觉醒是独立的 `sleepState` 输入，选择过程 S 的模式，不参与相位或 masking。清醒活动通过配置副本调节 τwake，
   不注入第二个剂量，因此 `S` 始终只有一个漂移方程，清醒期只升不降。
4. **关系** —— 按对象维护 Fiske 关系模型与 ECR 双维度；关系事件翻译成普通情绪脉冲，
   `support` 只对本轮负性脉冲做乘性缓冲，回避只改表达。关系状态绝不写入内核。

#### 8.2.1 关系建模（设计先验，不是 AI 情感实证）

对象用友好标签声明（`friend`、`romantic`、`family`、`colleague`、`stranger`…），标签只提供 Fiske 四模型
（`communal` / `authority` / `equality` / `market`）的默认值，可被显式 `model` 覆盖。标签是用户词汇，
不是心理学分类；"恋爱属于共同分享"只是原型配置，不是普遍定律。

| 事件 | 建模路径 | 是否进内核 |
| --- | --- | --- |
| `support` | 功能性支持 = **应激 × 支持交互项**：只缓冲本轮负性脉冲，无压力时完全无效；不产生情绪抬升 | 作用于已有脉冲 |
| `presence` | 结构性支持 = **主效应**：小幅 `trust` 脉冲，不依赖压力 | 是（普通脉冲） |
| `conflict` / `rejection` | 威胁 → `sadness` + `fear` 脉冲，幅度随依恋焦虑放大；亲密度下降 | 是（普通脉冲） |
| `disclosure` | 相互自我披露 → 亲密度累积（社会渗透），小幅 `trust` | 是（普通脉冲） |
| `affection` | 亲近线索 → `trust` + `joy`，亲密度累积 | 是（普通脉冲） |

表达层从**当前对象**读出：关系模型决定语气（温暖 / 对等 / 恭敬 / 交易），
有效亲密度（亲密度 ×（1 − 回避折扣））决定披露档位（表层 / 个人 / 亲密），
高回避叠加表达抑制提示，亲密共同分享关系才启用包容式 "we" 措辞。
这些是**风格指导**，不是"模型因此感到亲密"的主张；we-talk 的文献证据以相关为主，不作因果杠杆使用。

全部关系数据存在 `BridgeRuntimeState.relations`，按对象隔离、跨重启保留；`psyche_relation query` 可查看，
`remove` 可遗忘。内核依旧只看见八种情绪、稳态压力与烦躁——没有"人"这个概念。

### 8.3 情绪——几何、衰减与读出

每种情绪有一个约定的 Russell 原型坐标 `(valence, arousal)`（🟡 大致共识，🔴 具体数值；基本情绪在环上的位置本身有争议），
不是"测得"的个人数据；同一组锚点同时用于读出与投影。效价与唤醒视为正交；PA/NA 是同一平面旋转 45°，因此愉快与不愉快情绪可以共存。

相对静态基线的快慢相衰减：

```
fᵢ = lᵢ − logit(bᵢ) − sᵢ
λ_fast = ln2 / (hᵢ · fastRatio),   λ_slow = ln2 / (hᵢ · slowRatio)
fᵢ ← relax(fᵢ, 0, λ_fast, Δt),   sᵢ ← relax(sᵢ, 0, λ_slow, Δt)
lᵢ ← clamp(logit(bᵢ) + fᵢ + sᵢ, −30, 30)
```

每个脉冲**独立**阻尼：

```
g(u) = tanh(k·u) / tanh(k),   u ∈ [−1,1]
Wᵢᵢ = 1,  Wᵢⱼ = coupling · cos(θᵢ − θⱼ)   (i ≠ j)
Δlⱼ = gain · g(uᵢ) · Wᵢⱼ,   Δsⱼ = (1 − fastWeight) · Δlⱼ
```

cos 核是来自轮环角距的平滑启发式，**不是**实测共现矩阵。每轮只接受最强的三个阻尼脉冲，且使用同一个全局上限。
邻近情绪互相抬升，对立情绪互相抑制；κ<1 允许悲喜交加。

心境漂移是线性且有界的，并且只是读出投影——从不作为变化的 logit 基线：

```
drift ← clamp(drift − driftPerHour·Δt, −1, 0)
drift ← clamp(drift + moodRecovery · Σ g(uᵢ)·valenceᵢ, −1, 0)
intensityᵢ = sigmoid(lᵢ + driftGain · drift · valenceᵢ)
```

效价符号很重要：正性事件抬升心境，负性事件压低心境，缓解负性情绪也会抬升心境。
把 drift 排除在 logits 之外，才保持严格的半群性质。

`coreAffect` 是强度加权的情绪环质心，并用八个约定锚点的均值中心化；没有额外的 V 形项，也没有硬编码偏移。

### 8.4 困倦——双过程模型

```
S ← relax(S, target, 1/τ, Δt)
清醒时 target = ceiling，入睡时 target = floor；τ = τwake 或 τsleep
sleepiness = clamp(S − circadianAmplitude · cos(2π(hour − alertPeakHour)/24), floor, ceiling)
displaySleepiness = clamp(sleepiness + masking, floor, ceiling)
```

正的 `output` / `dose` 点数通过 `saturate(S, dose, ceiling, ceiling − floor)` 进入。masking 仅影响显示。
清醒活动的 `kind` 在**配置副本**上调节 τwake（费力缩短、休息延长），`S` 仍只有上面这一个漂移方程，
清醒期只会逼近 ceiling；`kind=sleep` 才把区间切到 τsleep 恢复。**没有第二个加性睡眠剂量**——那会双重驱动 S。

### 8.5 烦躁

```
friction ← relax(friction, 0, ln2 / halfLifeHours, Δt)
friction ← saturate(friction, dose, 100, saturationScale)
```

它渐近趋向 100，永不越界。注入的 `Friction:` 行仅在 ≥15 时出现。

### 8.6 持久化与迁移

智能体状态为 **v4**，存放在宿主的 `agent:<agentId>` 键下：

```
AgentState = { version: 4, core: CoreState, bridge: BridgeRuntimeState, ... }
```

写入按智能体缓存、合并与串行化；`agent_end` 会等待最后一次写入落定。runId 原子认领并持久化。
v2/v3 的 core 记录由内核净化器迁移；没有 core 对象的记录被视为新智能体。
桥接运行时（v2）保存昼夜相位、重复报告计数与按对象隔离的关系状态，使门控可跨重启延续；v1 记录在读取时迁移为空关系集。

---

## 9. 注入的提示词

所有面向模型的静态文案集中在 `src/messages.ts`。`src/injection.ts` 只渲染冻结的 `BridgeOutput`，
从不推进状态，也不从 logit 重算强度。

```text
<psyche-flow>

<按档位选择的信任守卫>

<data>
It is <weekday> <HH:mm> (<timezone>). Activity: <活动行>

Today: <事件文本>; …

Next: <日程行>; …
</data>

Mood: <强度≥22% 的前几种情绪，最多三个，或 "calm">

Friction: <mild | noticeable | strong | high>.       （仅 ≥15 时出现）

<精力行> <行为说明>[ <发送倾向提示>]
</psyche-flow>
```

- 守卫只否定内层 `<data>` 包装；情绪、烦躁与行为行是智能体自身的状态。每个档位都以高风险终端命令覆盖规则结尾。
- `<data>` 内的自由文本经过 HTML 转义，日程备注或事件文本中的闭合标签无法逃出该区域。
- `regulation` 改变行为后缀（`reappraisal` → 平实描述；`suppression` → 克制简短）；其中 `reappraisal` 还会在进入内核前衰减本轮情绪冲动（先行门控，Gross 1998/2002），改变实际强度，而 `suppression` 只改表达、不碰内核状态。
- 当前对象的关系状态追加一行表达风格提示（语气、披露档位、抑制、包容措辞）；它只改变语言呈现，不回写内核。没有对象时这段完全不出现。
- 超过档位字符上限时，先收缩数据区——日程、然后事件、然后时间/活动；情绪、烦躁与行为说明整体丢弃。骨架永不截断，失败即关闭。
- 语音与表情提示是确定性的倾向分，映射到 6 条消息窗口中的 0..6 配额。它们是提示而非命令。

---

## 10. 验证

```bash
npm run verify                        # 构建 + 全部单元测试（149 项）
node scripts/register-smoke.mjs       # 验证注册的钩子与工具
openclaw plugins inspect psyche-flow --runtime --json
```

`inspect` 应显示 `hookNames` 包含 `before_prompt_build` 与 `agent_end`，以及九个工具名称。
测试覆盖内核不变量（半群、有界、确定性、模糊测试）、桥接门控、v4 状态迁移与清单一致性。

---

## 11. 故障排查

| 现象 | 处理 |
| --- | --- |
| 没有注入、没有工具 | 智能体不在白名单：把 id 加入 `whitelist`，或设 `allSessions: true` |
| Gateway 启动失败，报 `Plugin entry is outside its captured source package` | 安装打包产物，不要用 `--link` |
| 钩子未生效 | 授予 `allowPromptModification` 与 `allowConversationAccess` |
| 设置面板为空 | 检查 `inspect` 是否有 `configSchema`；没有则重装 |
| 代码改动无效 | 重新构建、打包并安装 |
| `psyche_config_set` 拒绝补丁 | 旧字段名与直接状态写入已移除；改用 `personality/affect/sleep/friction`，并用 `psyche_feel` 改情绪 |
| `scope=global` 被拒绝 | 智能体不在白名单——白名单是唯一门槛 |

---

## 许可证

MIT — 见 [LICENSE](LICENSE)。作者 [aaaLittleCloud](https://github.com/aaaLittleCloud/openclaw-psyche-flow)。
