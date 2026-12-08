# PsycheFlow

English · [中文](README.zh-CN.md)

A [OpenClaw](https://docs.openclaw.ai) plugin that gives your agent a **living inner state** — a
per-turn emotion distribution, sleepiness, a classified schedule and cron random events — maintained
by the agent through model tools.

> [!NOTE]
> Version: 0.4.0. The full pipeline — emotion decay/blending, sleepiness drain, schedule drift and
> cron random events — is unit-tested (121 tests).

---

## 1. What it does

| System | What it models | What happens |
| --- | --- | --- |
| Emotion distribution | 8 emotions (joy/sadness/anger/calm/fear/disgust/surprise/contempt) that always sum to 1 | non-calm emotions decay back to their baseline by half-life; a background model call proposes a new distribution each turn, blended 6:4 with the current one (confidence gate + debounce) |
| Sleepiness | 0–100, starts at 0 | rises with work-like activities, falls only during sleep/rest, drains per reply character, and slowly rises while idle (`idlePerHour`, default +2/h); injected as a 10-level soft guidance (tone only, never truncates) |
| Classified schedule | 7 activity types (sleep/rest/work/sport/social/leisure/normal), each with a per-agent editable hourly sleepiness rate | sleep/rest recover (negative rate), the rest accumulate (positive rate); an in-progress activity drifts emotion toward its bias and adjusts sleepiness |
| Cron random events | 5-field cron + probability roll | supports exclusive groups, cooldown and effect duration; can shift emotion and sleepiness |
| Whitelist gate | fail-closed | only whitelisted agents get the injection and tools |

- The agent maintains its own state through model tools; the plugin never edits your config.
- The whitelist can only be changed by you in `openclaw.json` — model tools cannot touch it.
- Shared state (the global master schedule and template) can only be written by the model when you opt in via `allowSharedSchedule` / `allowTemplateWrites` (default `false`); otherwise tools only touch the current agent.

---

## 2. Boundaries and safety guarantees

| Question | Answer |
| --- | --- |
| Will it message me on its own? | **No.** The plugin only injects a state block into the prompt; it never sends messages. |
| Will it truncate the agent's output? | **No.** Sleepiness is only a 10-level soft guidance (tone only); it never truncates or blocks output. |
| Are non-whitelisted agents affected? | **No.** Fail-closed: agents outside the whitelist are neither injected nor exposed to the tools. |
| Can the model escalate its own privileges? | **No.** The whitelist can only be changed by you in `openclaw.json`; the `psyche_config_*` tools cannot touch it. |
| Can the model change shared settings? | **Only if you opt in.** `allowSharedSchedule` / `allowTemplateWrites` default to `false`; `scope=global` / `scope=template` writes are rejected until you enable the relevant switch in `openclaw.json`. |
| Will it write files or change my config? | **No.** State lives in the host's keyed store; the plugin writes no files and never changes your config. |

---

## 3. Install

Requires Node.js ≥ 24.16.0 (< 25) or ≥ 26.1.0, and OpenClaw ≥ 2026.11.5.

### 3.1 Users (published package)

```bash
openclaw plugins install openclaw-psyche-flow --accept-capabilities
openclaw plugins enable psyche-flow
openclaw plugins inspect psyche-flow --runtime --json   # loaded means success
```

### 3.2 Developers (from source)

> [!WARNING]
> Install the **packed artifact**. `plugins install --link .` and `plugins.load.paths` make the
> Gateway fail at sidecar startup with `Plugin entry is outside its captured source package`.

```bash
npm install
npm run build                  # TypeScript → dist/
npm pack                       # → openclaw-psyche-flow-0.4.0.tgz

openclaw plugins install npm-pack:./openclaw-psyche-flow-0.4.0.tgz --force --accept-capabilities
openclaw plugins enable psyche-flow
openclaw plugins inspect psyche-flow --runtime --json
```

Expected: `status=loaded`, `imported=true`, two hooks (`before_prompt_build`, `agent_end`) and seven
tools.

Uninstall:

```bash
openclaw plugins uninstall psyche-flow --force
```

---

## 4. First-time setup (most important: whitelist + hook authorization)

Configure from the terminal:

```bash
openclaw config set plugins.entries.psyche-flow.hooks.allowPromptInjection true
openclaw config set plugins.entries.psyche-flow.hooks.allowConversationAccess true
openclaw config set plugins.entries.psyche-flow.config.whitelist '["main"]' --json
```

Or open **Settings → Plugins → PsycheFlow**, or edit `openclaw.json` directly:

```json5
{
  "plugins": {
    "entries": {
      "psyche-flow": {
        "enabled": true,
        "hooks": {
          "allowPromptInjection": true,    // allows the injected state block (before_prompt_build)
          "allowConversationAccess": true  // allows reading the conversation (agent_end emotion update)
        },
        "config": {
          "whitelist": ["main"],       // which agent gets the inner state
          "allSessions": false,        // true = all agents, ignore the whitelist
          "allowSharedSchedule": false, // true = let agents write the global master schedule (scope=global)
          "allowTemplateWrites": false, // true = let agents write the global template (scope=template)
          "voiceOutput": false,        // true = prompt a per-turn voice-message probability (for agents with a TTS model)
          "defaultAgentId": "main",
          "timezone": "Asia/Shanghai",
          "budgetChars": 1200          // hard character budget for the injected block (200–4000)
        }
      }
    }
  }
}
```

**`whitelist` is "who gets the inner state".** It is empty by default (fail-closed) — nothing
happens until you add an agent. The two hooks are denied by default; you must opt in, otherwise
injection and emotion updates won't run.

---

## 5. Model tools

After install and authorization, the agent automatically gets seven tools (you can also just ask it to
use them in conversation):

| Tool | Purpose |
| --- | --- |
| `psyche_schedule_set` / `psyche_schedule_query` | maintain/query the classified schedule (weekly or one-off; `scope=global` needs `allowSharedSchedule`) |
| `psyche_event_set` / `psyche_event_query` | maintain/query cron random events (groups, cooldown, emotion/sleepiness deltas) |
| `psyche_config_set` / `psyche_config_query` | change/view safe config (timezone, budget, emotions, sleepiness, events, per-agent schedule-type rates; `scope=template` needs `allowTemplateWrites`) |
| `psyche_state_reset` | reset the current agent's state to template defaults (all, or one of emotions/sleepiness/schedule/events/config) |

The whitelist is the one thing the tools can never change.

---

## 6. Common settings

| Field | Default | Meaning |
| --- | --- | --- |
| `whitelist` | `[]` | agent ids that get the inner state (max 10) |
| `allSessions` | `false` | `true` = all agents, ignore the whitelist |
| `allowSharedSchedule` | `false` | `true` = let whitelisted agents write the global master schedule via `scope=global` |
| `allowTemplateWrites` | `false` | `true` = let whitelisted agents write the global template via `scope=template` |
| `allowSharedWrites` | `false` | deprecated: enabling it turns on both switches above |
| `timezone` | `Asia/Shanghai` | timezone for schedule/event/time labels |
| `budgetChars` | `1200` | hard character budget for the injected block |
| `refreshMinutes` | `5` | time-label rounding granularity in minutes |
| `emotions.updateEnabled` | `true` | background emotion auto-update on/off |
| `emotions.blend` | `0.6` | model:current blend ratio |
| `emotions.minConfidence` | `50` | confidence threshold for a model emotion update (0–100) |
| `sleepinessCfg.drainPerReplyChar` | `0.01` | sleepiness gained per reply character |
| `sleepinessCfg.idlePerHour` | `2` | sleepiness gained per hour while idle (0–20) |
| `initialSleepiness` | `0` | starting sleepiness for new agents (0–100); `psyche_state_reset` also restores to it |
| `scheduleTypes` | 7 defaults | per-hour sleepiness rate per activity type (sleep/rest negative, others positive; editable per agent) |
| `randomEventsEnabled` | `true` | master switch for random events |
| `voiceOutput` | `false` | `true` = injected prompt states a per-turn voice probability derived from mood/sleepiness (more voice when very happy, sad, or tired); intended for agents with a TTS model |

Per-agent overrides (`timezone`/`budgetChars`/`refreshMinutes`/`emotions`/`sleepinessCfg`/`scheduleTypes`/`randomEventsEnabled`/`randomEvents`/`voiceOutput`) made with `psyche_config_set scope=agent` are stored only when explicitly set. Otherwise the agent stays "unset" and falls back to the global value above — so the agent layer stays clean by default.

---

## 7. How to verify it works

```bash
npm test                                  # 121 unit tests
npm run build                             # type-check + emit dist/
node scripts/register-smoke.mjs           # verify the registered hooks and tools
openclaw plugins inspect psyche-flow --runtime --json
```

`inspect` should show `hookNames` containing `before_prompt_build` and `agent_end`, plus the seven
tool names.

---

## 8. Troubleshooting

| Symptom | Fix |
| --- | --- |
| No injection, no tools | agent not whitelisted: add its id to `whitelist`, or set `allSessions: true` |
| Gateway won't start, `Plugin entry is outside its captured source package` | you installed with `--link`; install the packed artifact instead |
| Hooks not active | `allowPromptInjection` / `allowConversationAccess` not granted; set them to `true` |
| Settings panel is empty | stale install: `inspect` for `configSchema`, reinstall if needed |
| Code changes have no effect | installed a snapshot: `npm run build && npm pack`, then reinstall |
| `scope=global` / `scope=template` rejected | `allowSharedSchedule` / `allowTemplateWrites` are off by default; set the relevant one to `true` |

---

## 9. Known limits

- Sleepiness only soft-guides tone (10 levels); it never truncates or blocks output.
- The whitelist is user-managed only; the model cannot self-escalate via tools.
- Shared writes (`scope=global` / `scope=template`) are opt-in via `allowSharedSchedule` / `allowTemplateWrites` and default off.

---

## License

MIT — see [LICENSE](LICENSE). Author [aaaLittleCloud](https://github.com/aaaLittleCloud/openclaw-psyche-flow).
