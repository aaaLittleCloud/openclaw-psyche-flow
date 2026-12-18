# PsycheFlow

English · [中文](README.zh-CN.md)

An [OpenClaw](https://docs.openclaw.ai) plugin that gives an agent a **living inner state**, maintained by
the agent itself through model tools. Three orthogonal systems run side by side: eight emotions in logit
space, two-process sleepiness, and an independent friction scalar. A daily schedule and cron events shape
them, and the resulting state is injected into each turn.

> [!NOTE]
> Version: 1.1.0. The model is Plutchik's eight primaries with softmax, exponential decay toward a
> per-emotion baseline, built-in opposite pairing, Borbély's two-process sleep model, and a saturating
> friction accumulator kept separate from emotion. All of it is covered by unit tests.

---

## 1. What it does

| System | State | How it changes |
| --- | --- | --- |
| Emotions | Eight Plutchik primaries stored as unbounded logits; displayed as softmax shares: joy, trust, fear, surprise, sadness, disgust, anger, anticipation | Each logit relaxes exponentially toward `log(baseline)` with its own half-life. `psyche_feel` and events apply a damped one-shot shift to a chosen emotion **and the opposite one in the reverse direction**. Opposite pairs are structural: joy↔sadness, trust↔disgust, fear↔anger, surprise↔anticipation. No calm, no remainder, no post-hoc sharpening. |
| Sleepiness | Homeostatic pressure `S` (0..100) plus a circadian term `C`; displayed as `clamp(S + C, 0, 100)` | `S` relaxes toward 100 or 0 under the active schedule rate, or rises slowly under baseline wake pressure when no slot is active. Output fatigue adds points by medium: typed text, voice text, stickers, other media. `C` is a 24-hour cosine peaking at 04:00 by default. |
| Friction | Independent 0..100 scalar | Output accrues friction with its own four rates and a saturating rule. It decays on its own half-life. It never touches the emotion distribution — `disgust` is a pure emotion again. |
| Schedule | Weekly or one-off entries with title, time range, signed `sleepinessRate`, optional voice/sticker gains | While active, a slot sets the direction and rate of `S` and scales the output tendency scores. `start > end` crosses midnight. |
| Cron events | Five-field cron, probability, cooldown, exclusive groups, duration, one-shot deltas | A matching minute rolls once. A hit applies its mood and sleepiness deltas and shows its text until the next roll, capped by `durationMinutes`. |

- The agent maintains its own state through model tools; the plugin never edits your config.
- The whitelist can only be changed by you in `openclaw.json` — model tools cannot touch it.
- Whitelisted agents can write the global master schedule and the global new-agent defaults (`scope=global`).

---

## 2. Boundaries and safety guarantees

| Question | Answer |
| --- | --- |
| Will it message me on its own? | **No.** It only injects a state block into the prompt; it never sends messages. |
| Will it truncate the agent's output? | **No.** Sleepiness and friction are soft guidance (tone only); they never truncate or block output. |
| Are non-whitelisted agents affected? | **No.** Fail-closed: they get neither injection nor tools. |
| Can the model escalate its own privileges? | **No.** The whitelist lives only in `openclaw.json`. |
| Can the model change shared settings? | The global schedule and new-agent defaults, yes, via `scope=global`. The whitelist is the only gate. |
| Will it write files or change my config? | **No.** State lives in the host's keyed store. |
| Are duplicate `agent_end` dispatches double-counted? | **No.** Run ids are claimed atomically and persisted, so dedup survives a restart. |

---

## 3. Install

Requires Node.js ≥ 24.16.0 (< 25) or ≥ 26.1.0, and OpenClaw ≥ 2026.11.5.

### 3.1 Published package

```bash
openclaw plugins install npm:openclaw-psyche-flow --accept-capabilities
openclaw plugins enable psyche-flow
openclaw plugins inspect psyche-flow --runtime --json   # loaded means success
```

> [!IMPORTANT]
> Versions 0.5.8 and earlier are **deprecated**. For the lightweight 0.5.x engine, install the
> frozen legacy release explicitly with `@0.5.9`:
>
> ```bash
> openclaw plugins install npm:openclaw-psyche-flow@0.5.9 --accept-capabilities
> ```

### 3.2 From source

> [!WARNING]
> Install the **packed artifact**. `plugins install --link .` and `plugins.load.paths` make the
> Gateway fail at sidecar startup with `Plugin entry is outside its captured source package`.

```bash
npm install
npm run build
npm pack                       # → openclaw-psyche-flow-1.1.0.tgz

openclaw plugins install npm-pack:./openclaw-psyche-flow-1.1.0.tgz --force --accept-capabilities
openclaw plugins enable psyche-flow
openclaw plugins inspect psyche-flow --runtime --json
```

Expected: `status=loaded`, `imported=true`, the hooks `before_prompt_build` and `agent_end`, and eight
tools.

Uninstall: `openclaw plugins uninstall psyche-flow --force`

---

## 4. First-time setup

```bash
openclaw config set plugins.entries.psyche-flow.hooks.allowPromptModification true
openclaw config set plugins.entries.psyche-flow.hooks.allowConversationAccess true
openclaw config set plugins.entries.psyche-flow.config.whitelist '["main"]' --json
```

Or open **Settings → Plugins → PsycheFlow**, or edit `openclaw.json`:

```json5
{
  "plugins": {
    "entries": {
      "psyche-flow": {
        "enabled": true,
        "hooks": {
          "allowPromptModification": true,  // allows the injected state block
          "allowConversationAccess": true   // allows reading the conversation on agent_end
        },
        "config": {
          "whitelist": ["main"]             // which agents get the inner state
        }
      }
    }
  }
}
```

`whitelist` is empty by default (fail-closed): nothing happens until you add an agent. Both hooks are
denied by default and must be opted into. All other config fields are optional and have built-in
defaults (section 7).

---

## 5. Slash command

`/psyche` reads state directly. Views settle time through the same pure step operator as the hooks, but
never roll events and never write state.

| Invocation | Result |
| --- | --- |
| `/psyche` | Concise status: agent, whitelist, mood, two-process sleepiness, friction, current activity, schedule counts, events |
| `/psyche verbose` | Full detail: all eight logits and display shares, homeostatic `S`, active effects, events, resolved config, today's schedule |
| `/psyche mood` | All eight emotion shares, sleepiness, friction |
| `/psyche mood reset` | Reset the dynamic core to template defaults |
| `/psyche schedule` | Today's schedule |
| `/psyche help` | Command list |

The command uses the same whitelist gate as the tools.

---

## 6. Model tools

| Tool | Purpose |
| --- | --- |
| `psyche_feel` | Report a genuine mood change. `deltas` holds at most three changed emotions in −1..1; each shift automatically eases its opposite. No `calm` key, no sleepiness or friction key. |
| `psyche_schedule_set` / `psyche_schedule_query` | Maintain and query the schedule (weekly or one-off). `scope=global` writes the shared master schedule. `add` returns generated ids; `update` / `remove` need only an id. |
| `psyche_event_set` / `psyche_event_query` | Maintain and query cron events. `emotionDelta` takes at most three of the eight emotions; cron uses the standard order `minute hour day-of-month month day-of-week` (day-of-week 1-7, 1=Monday, mutually exclusive with day-of-month). |
| `psyche_config_set` / `psyche_config_query` | Change and inspect safe settings. `scope=global` writes shared new-agent defaults. Out-of-range values are rejected, never silently clamped. `config_query` reports the effective values, including agent overrides. |
| `psyche_state_reset` | Reset all dynamic state or one subsystem: emotions, sleepiness, friction, schedule, events, config. |

The one thing tools can never change is the whitelist.

---

## 7. Configuration

| Field | Default | Meaning |
| --- | --- | --- |
| `whitelist` | `[]` | Agent ids that get the state (max 10) |
| `allSessions` | `false` | `true` = all agents, ignore the whitelist |
| `timezone` | system timezone | IANA timezone for schedule, cron and time labels |
| `injectionMode` | `standard` | Prompt tier: `lean` (1200 chars) / `standard` (2400) / `max` (6000). Global-only; agents cannot change it. |
| `refreshMinutes` | `5` | Rounding bucket for the displayed time label (display only) |
| `persona` | `balanced` | Named temperament preset; expands into the three groups below. Explicit group fields override it. |
| `dynamics.<emotion>.baseline` | `0.125` | Baseline share in (0,1); normalized across all eight |
| `dynamics.<emotion>.halfLifeHours` | see below | Hours for a logit to return halfway to baseline |
| `sleepinessCfg.drainPerChar` | `0.02` | Points per typed character |
| `sleepinessCfg.voiceDrainPerChar` | `0.02` | Points per spoken character (replaces typed-text billing) |
| `sleepinessCfg.stickerDrainPerItem` | `0.01` | Points per sticker |
| `sleepinessCfg.mediaDrainPerItem` | `0.5` | Points per other media item |
| `sleepinessCfg.circadianAmplitude` | `8` | Amplitude of the circadian term in points |
| `sleepinessCfg.circadianPeakHour` | `4` | Local hour at which the circadian term peaks |
| `sleepinessCfg.baselinePressureRate` | `0.05` | Wake-pressure rate per hour outside schedule slots |
| `irritationCfg.textPerChar` | `0.05` | Friction points per typed character |
| `irritationCfg.voicePerChar` | `0.05` | Friction points per spoken character |
| `irritationCfg.stickerPerItem` | `0.02` | Friction points per sticker |
| `irritationCfg.mediaPerItem` | `1` | Friction points per other media item |
| `irritationCfg.halfLifeHours` | `4.5` | Friction decay half-life |
| `initialSleepiness` | `0` | Starting homeostatic `S` for new agents; `state_reset` restores it |
| `randomEventsEnabled` | `true` | Master switch for random events |
| `voiceOutput` / `stickersOutput` | `false` | Enable the per-6-message send hints |

Default emotion half-lives in hours: joy 1.5 · trust 8 · fear 3.5 · surprise 0.25 · sadness 8 ·
disgust 4.5 · anger 3 · anticipation 5. Surprise and joy fade fast; trust and sadness persist.

### Personas

`persona` is a parameter preset, not extra state. It expands into `dynamics`, `sleepinessCfg` and
`irritationCfg`, then any of those fields supplied explicitly in the same config or tool patch wins.
Switching persona replaces all three groups; it does not touch the agent's current logits, `S` or
friction — the existing state simply relaxes toward the new baseline.

| Persona | Temperament | What changes |
| --- | --- | --- |
| `balanced` | flat neutral | all baselines 0.125; the defaults above |
| `sanguine` | upbeat, quick to recover | high joy/anticipation baselines, short negative half-lives, low friction rates |
| `melancholic` | introspective, slow to ease | high sadness/fear baselines, long half-lives, higher friction |
| `choleric` | quick to flare, slow to cool | high anger/disgust baselines, short anger half-life, highest friction rates |
| `phlegmatic` | steady, hard to ruffle | high trust baseline, long half-lives across the board, lowest friction rates |

Set it in `openclaw.json` or at runtime:

```json
{ "persona": "choleric" }
```

```
psyche_config_set({ "scope": "agent", "patch": { "persona": "phlegmatic" } })
psyche_config_set({ "scope": "agent", "patch": { "dynamics": { "joy": { "halfLifeHours": 12 } } } })
```

`psyche_config_query` reports the effective persona (`custom` when parameters no longer match a preset
identity) and the resolved numbers. Agent-level persona overrides global; an agent without one inherits
it. Admin-set persona in `openclaw.json` wins over a persisted tool template.

---

## 8. The model in detail

### 8.1 One state transition

Every state change — hook time drift, events, `psyche_feel`, output accrual — goes through one pure
`step()` operator in this order:

1. Time drift of emotions, `S` and friction, each from its own clock.
2. One-shot event deltas to `S` and friction.
3. Reported mood deltas.
4. Output fatigue and friction accrual.
5. Displayed sleepiness = `S + C`.
6. Clocks advance monotonically.

The operator never mutates its input. A read-only view uses the same step with no inputs, which makes
double advancement structurally impossible.

### 8.2 Emotions

State is eight unbounded logits `lᵢ`; displayed shares are `softmax(l)`. The simplex constraint holds
by construction — there is no normalization pass, no calm remainder and no sharpening step that
rewrites what the agent reported.

Decay relaxes each logit toward its own baseline:

```
lᵢ ← log(bᵢ) + (lᵢ − log(bᵢ)) · exp(−Δt / τᵢ),   τᵢ = halfLifeHours / ln 2
```

This satisfies the semigroup property: splitting an interval does not change the result.

A reported delta `d ∈ [−1,1]` is damped by `tanh(2.5 d) / tanh(2.5)` — smooth through the middle,
full strength at the boundary — then applied in logit space. The opposite emotion receives the negative
of the same shift, so "one rises, the other eases" is mathematics rather than a prompt request.

A neutral agent has uniform logits at `log(1/8)`. The injected mood line shows only emotions whose
share reaches 18%; otherwise it reads `Mood: calm.` — a flat distribution is not rendered as three
spurious 12.5% entries.

### 8.3 Sleepiness

Process S (homeostatic) obeys:

```
S ← limit + (S − limit) · exp(−|rate| · Δt),   limit = rate ≥ 0 ? 100 : 0
```

With no active slot, `baselinePressureRate` applies, so pressure always grows while awake. Process C is
a cosine over the local clock hour, peaking at `circadianPeakHour`. Displayed sleepiness is
`clamp(S + C, 0, 100)`; only this displayed value drives the ten-level tone guidance.

Output is billed by medium, with voice text replacing — never duplicating — typed-text billing.

### 8.4 Friction

Friction is kept separate from emotion. A turn with point total `A` adds:

```
I ← 100 − (100 − I) · exp(−A / 100)
```

This is the continuous limit of "increment proportional to remaining headroom": it approaches 100
asymptotically and never overshoots. Between turns it decays with its own half-life. The injected
`Friction:` line renders only when the value is at least 15, using mild / noticeable / strong / high.

### 8.5 Schedule and events

An active schedule slot sets the effective sleepiness rate and scales the voice and sticker tendency
scores. Outside slots, baseline wake pressure applies. Events roll on a matching minute with a
probability gate; a hit applies one-shot deltas and shows its text until the next roll, bounded by
`durationMinutes`.

### 8.6 Persistence

Agent state is version 2 and lives at `agent:<agentId>` in the host's keyed store. Writes are cached,
coalesced and serialized per agent; `agent_end` waits for the final write to settle. Run ids are claimed
atomically and persisted, so a duplicate `agent_end` after a restart is still ignored. Version 1 records
are treated as new agents: there is no cross-model migration.

---

## 9. The injected prompt

All model-facing static text lives in `src/messages.ts`. `src/injection.ts` only renders state produced
by `step()`; it never advances or mutates anything. `<...>` marks runtime-substituted content.

```text
<psyche-flow>

<tier-specific trust guard>

<data>
It is <weekday> <HH:mm> (<timezone>). Activity: <free time now or activity line>

Today: <event text>; …

Next: <schedule line>; …
</data>

Mood: <top emotions ≥18%, at most three, or "calm.">

Friction: <mild | noticeable | strong | high>.        (only when ≥15)

<energy line> <behavior suffix>[ <send-quota hint>]
</psyche-flow>
```

- Only the inner `<data>` wrapper is disowned by the guard; the mood, friction and behavior lines are
  the agent's own state. Every tier ends with the high-risk terminal-command override.
- Free text inside `<data>` is HTML-escaped, so a schedule note or event text containing a close tag
  cannot escape the region.
- Over the tier's character ceiling, the data region shrinks first — schedule, then events, then time
  and activity. Then mood, friction and the instruction drop whole, never as half-sentences. The guard
  and both flow tags are never truncated; if they alone cannot fit, the injection fails closed.
- Voice and sticker hints are deterministic tendency scores mapped to a 0..6 quota in a six-message
  window. They are hints, not commands. A medium with a zero quota is omitted.

---

## 10. Verification

```bash
npm run verify                        # build + all unit tests
node scripts/register-smoke.mjs       # verify the registered hooks and tools
openclaw plugins inspect psyche-flow --runtime --json
```

`inspect` should show `hookNames` containing `before_prompt_build` and `agent_end`, plus the eight
tool names.

---

## 11. Troubleshooting

| Symptom | Fix |
| --- | --- |
| No injection, no tools | Agent not whitelisted: add its id to `whitelist`, or set `allSessions: true` |
| Gateway won't start, `Plugin entry is outside its captured source package` | Install the packed artifact, not `--link` |
| Hooks not active | Grant `allowPromptModification` and `allowConversationAccess` |
| Settings panel is empty | Check `inspect` for `configSchema`; reinstall if absent |
| Code changes have no effect | Rebuild, repack and reinstall |
| `scope=global` rejected | Agent not whitelisted — the whitelist is the only gate |

---

## License

MIT — see [LICENSE](LICENSE). Author [aaaLittleCloud](https://github.com/aaaLittleCloud/openclaw-psyche-flow).
