# PsycheFlow

English · [中文](README.zh-CN.md)

An [OpenClaw](https://docs.openclaw.ai) plugin that gives any agent a **living inner state** — a
per-turn emotion distribution, sleepiness, a classified schedule and cron random events — injected
into context and maintained by the agent through model tools.

> **Status: stable.** The full pipeline — emotion decay/blending, sleepiness drain, schedule-aware
> drift and cron random events — is implemented and unit-tested (80 tests). Personality is left to
> OpenClaw's own `SOUL.md`; long-term memory is left to the built-in memory-core.

---

## 1. What it does

| System | What it models | What happens |
| --- | --- | --- |
| Emotion distribution | 8 emotions (joy/sadness/anger/calm/fear/disgust/surprise/contempt) that always sum to 1 | non-calm emotions decay back to their baseline by half-life; a background model call proposes a new distribution each turn, blended 6:4 with the current one (confidence gate + debounce) |
| Sleepiness | 0–100, starts at 0 | rises with work-like activities, falls only during sleep/rest, drains per reply character, and slowly rises while idle (`idlePerHour`, default +2/h); injected as a 10-level soft guidance (tone only, never truncates) |
| Classified schedule | 7 activity types (sleep/rest/work/sport/social/leisure/normal), each with a per-session editable hourly sleepiness rate | sleep/rest recover (negative rate), the rest accumulate (positive rate); an in-progress activity drifts emotion toward its bias and adjusts sleepiness |
| Cron random events | 5-field cron + probability roll | supports exclusive groups, cooldown and effect duration; can shift emotion and sleepiness |
| Whitelist gate | fail-closed | only whitelisted agents get the injection and tools |

- The agent maintains its own state through model tools; the plugin never edits your config.
- The whitelist can only be changed by you in `openclaw.json` — model tools cannot touch it.

---

## 2. Install

Requires Node.js ≥ 24.16.0 (< 25) or ≥ 26.1.0, and OpenClaw ≥ 2026.11.5.

### 2.1 Users (published package)

```bash
openclaw plugins install npm:openclaw-psyche-flow --accept-capabilities
openclaw plugins enable psyche-flow
openclaw plugins inspect psyche-flow --runtime --json   # loaded means success
```

Two things to note:

- The `npm:` prefix is required — OpenClaw searches ClawHub by default, and only `npm:` selects
  the npm registry.
- Do **not** `npm install openclaw-psyche-flow` directly: that drops it into the current directory as a
  plain dependency and does not link it to your OpenClaw install.

### 2.2 Developers (from source)

> ⚠️ Install the **packed artifact**. `plugins install --link .` and `plugins.load.paths` make the
> Gateway fail at sidecar startup with `Plugin entry is outside its captured source package`.

```bash
npm install
npm run build                  # TypeScript → dist/
npm pack                       # → openclaw-psyche-flow-0.1.0.tgz

openclaw plugins install npm-pack:./openclaw-psyche-flow-0.1.0.tgz --force --accept-capabilities
openclaw plugins enable psyche-flow
openclaw plugins inspect psyche-flow --runtime --json
```

Expected: `status=loaded`, `imported=true`, two hooks (`before_prompt_build`, `agent_end`) and six
tools (`psyche_schedule_set`, `psyche_schedule_query`, `psyche_event_set`, `psyche_event_query`,
`psyche_config_set`, `psyche_config_query`).

Uninstall:

```bash
openclaw plugins uninstall psyche-flow --force
```

---

## 3. Settings

Open **Settings → Plugins → PsycheFlow**, or edit `plugins.entries.psyche-flow.config` directly.
Every field is schema-validated; invalid values are rejected.

### 3.1 Activation and scope (`whitelist` / `allSessions` / `defaultAgentId`)

```json5
{
  "whitelist": ["main"],   // which agent ids get the injection and tools (max 10)
  "allSessions": false,    // true = all sessions, ignore the whitelist
  "defaultAgentId": "main" // fallback agent for the background emotion-update inference
}
```

By default nothing is injected until you whitelist an agent (fail-closed). The whitelist is
**user-only** — the model tools cannot change it.

### 3.2 Hooks you must authorize

The plugin relies on two hooks; OpenClaw denies them by default, so you must opt in:

```json5
{
  "plugins": {
    "entries": {
      "psyche-flow": {
        "enabled": true,
        "hooks": {
          "allowPromptInjection": true,    // allows the injected state block (before_prompt_build)
          "allowConversationAccess": true  // allows reading the conversation (agent_end emotion update)
        }
      }
    }
  }
}
```

### 3.3 Injection (`timezone` / `budgetChars` / `refreshMinutes`)

| Field | Default | Meaning |
| --- | --- | --- |
| `timezone` | `Asia/Shanghai` | timezone used for schedule/event/time labels |
| `budgetChars` | `1200` | hard character budget for the injected state block (200–4000) |
| `refreshMinutes` | `5` | time-label rounding granularity in minutes (1–60) |

### 3.4 Emotion (`emotions.*`)

| Field | Default | Meaning |
| --- | --- | --- |
| `emotions.updateEnabled` | `true` | background emotion auto-update on/off |
| `emotions.blend` | `0.6` | model:current blend ratio |
| `emotions.minConfidence` | `50` | confidence threshold for accepting a model update (0–100) |
| `emotions.debounceMinutes` | `2` | minimum gap between emotion updates |
| `emotions.timeoutMs` | `8000` | background inference timeout |

### 3.5 Sleepiness / random events

| Field | Default | Meaning |
| --- | --- | --- |
| `sleepinessCfg.drainPerReplyChar` | `0.01` | sleepiness gained per reply character |
| `sleepinessCfg.idlePerHour` | `2` | sleepiness gained per hour while idle (0–20) |
| `scheduleTypes[]` | 7 defaults | per-hour sleepiness rate per activity type (sleep/rest negative, others positive; editable per session) |
| `randomEventsEnabled` | `true` | master switch for cron random events |

`randomEvents` entries support `cron` (5 fields: minute/hour/weekday/date/month), `probability`,
`cooldownDays`, `durationMinutes`, `sleepinessDelta`, `emotionDeltas` and `exclusiveGroup`
(mutually-exclusive groups). Three defaults are shipped: a good night's sleep, a nightmare, and a
small joy.

---

## 4. Model tools

After install and authorization, the agent automatically gets six tools (you can also just ask it
to use them in conversation):

| Tool | Purpose |
| --- | --- |
| `psyche_schedule_set` / `psyche_schedule_query` | maintain/query the classified schedule (weekly or one-off) |
| `psyche_event_set` / `psyche_event_query` | maintain/query cron random events (groups, cooldown, deltas) |
| `psyche_config_set` / `psyche_config_query` | change/view safe config (timezone, budget, emotions, sleepiness, events, per-session schedule-type rates) |

The whitelist is the one thing the tools can never change.

---

## 5. Verification and troubleshooting

```bash
npm test                                    # 80 unit tests
npm run build                               # type-check + emit dist/
node scripts/register-smoke.mjs             # verify the registered hooks and tools
openclaw plugins inspect psyche-flow --runtime --json
```

`inspect` should show `hookNames` containing `before_prompt_build` and `agent_end`, plus the six
tool names.

| Symptom | Cause | Fix |
| --- | --- | --- |
| No injection, no tools | agent not whitelisted | add the agent id to `whitelist` (or set `allSessions: true`) |
| `Plugin entry is outside its captured source package`, Gateway won't start | installed with `--link` / `plugins.load.paths` | install the `npm-pack:` artifact and drop that load path |
| Hooks not active | `allowPromptInjection` / `allowConversationAccess` not granted | set both to `true` under `hooks` |
| Settings panel is empty | stale install without the manifest | reinstall and re-inspect `configSchema` |
| Code changes have no effect | the installed copy is a snapshot | `npm run build && npm pack`, reinstall |

---

## 6. Known limits

- Personality is deliberately out of scope: use OpenClaw's `SOUL.md`.
- Long-term memory is deliberately out of scope: use the built-in memory-core.
- Sleepiness only soft-guides tone (10 levels); it never truncates or blocks output.
- The whitelist is user-managed only; the model cannot self-escalate via tools.

---

## 7. License and citation

MIT — see [LICENSE](LICENSE).

```bibtex
@software{psyche-flow,
  author  = {aaaLittleCloud},
  title   = {PsycheFlow: living inner state for OpenClaw agents},
  year    = {2026},
  url     = {https://github.com/aaaLittleCloud/openclaw-psyche-flow}
}
```
