# PsycheFlow

English · [中文](README.zh-CN.md)

An [OpenClaw](https://docs.openclaw.ai) plugin that gives an agent a **living inner state**, maintained by
the agent itself through model tools. The scientific model is a zero-dependency core; a thin bridge is
the only path from host inputs into that core; the rendered prompt consumes one frozen snapshot of the
result. There is no second set of mathematics in the host layer.

> [!NOTE]
> Version: 2.0.0, state schema v4. Emotion is eight independent Plutchik intensities on a Russell
> valence–arousal geometry (sigmoid, each in (0,1), able to coexist), with biphasic decay and a smooth
> wheel-coupling kernel. Sleep is Borbély/Daan two-process. Mood drift is linear, as reported by
> Jangraw et al. 2023. Personality is Big Five, not four humours. All model state changes go through
> one `advance()` facade and exactly one core `step()` per turn.
> The 0.5.x engine remains available as a lightweight alternative (`openclaw-psyche-flow@0.5.9`);
> 0.5.8 and earlier are deprecated.

---

## 1. What it does

| Layer | State | How it changes |
| --- | --- | --- |
| Scientific core (`src/core/**`) | `CoreState`: emotion logits + slow phase, homeostatic pressure `S`, friction, mood drift, four monotonic clocks | Pure `step(state, now, cfg, events)`. No imports from the host, no knowledge of hooks, tools, cron or OpenClaw. |
| Bridge (`src/bridge/**`) | `BridgeRuntimeState`: circadian phase offset + per-emotion habituation records | Translates every external `PsycheInput` into one `CoreEvent[]`, applies three literature gates, then runs exactly one `step()`. |
| Host / rendering | `AgentState` v4 = persisted core + bridge runtime + schedule/events/overrides | Renders from the frozen `BridgeOutput` only. It never re-derives intensity from logits and never calls `step()` itself. |

Three orthogonal systems run side by side:

| System | State | Scientific anchor |
| --- | --- | --- |
| Emotions | Eight independent intensities: joy, trust, fear, surprise, sadness, disgust, anger, anticipation | Plutchik wheel + Russell circumplex (Barrett & Russell 1998); positive and negative affect can co-occur (Watson & Tellegen 1985). No softmax, no sum-to-1, no `calm` remainder. |
| Sleepiness | Homeostatic pressure `S` (floor..ceiling) plus a circadian alerting term `C`; displayed as `clamp(S − C + masking, floor, ceiling)` | Daan, Beersma & Borbély 1984: τw=18.2 h, τs=4.2 h. Process C peaks at 17:00 by default, giving the human ≈05:00 sleepiness dip. |
| Friction | Independent scalar in 0..100 | Engineering accumulator for output cost pressure. It never writes into the emotion distribution; `disgust` is a pure emotion again. |

- The agent maintains its own state through model tools; the plugin never edits your config.
- The whitelist can only be changed by you in `openclaw.json` — model tools cannot touch it.
- Whitelisted agents can write the global master schedule and new-agent defaults (`scope=global`).

---

## 2. Boundaries and safety guarantees

| Question | Answer |
| --- | --- |
| Will it message me on its own? | **No.** It only injects a state block into the prompt; it never sends messages. |
| Will it truncate the agent's output? | **No.** Sleepiness, friction and regulation are soft guidance; they never truncate or block output. |
| Are non-whitelisted agents affected? | **No.** Fail-closed: they get neither injection nor tools. |
| Can the model escalate its own privileges? | **No.** The whitelist lives only in `openclaw.json`. |
| Can the model change shared settings? | The global schedule and new-agent defaults, yes, via `scope=global`. The whitelist is the only gate. |
| Can the model write core state directly? | **No.** Direct state writes were removed. `psyche_feel` and fired cron events submit affect deltas; output counts return through `output` inputs. |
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
npm pack                       # → openclaw-psyche-flow-2.0.0.tgz

openclaw plugins install npm-pack:./openclaw-psyche-flow-2.0.0.tgz --force --accept-capabilities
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

`/psyche` reads state through the same facade as the hooks, but never rolls events and never persists a
read-only snapshot.

| Invocation | Result |
| --- | --- |
| `/psyche` | Concise status: agent, whitelist, mood, two-process sleepiness, friction, current activity, schedule counts, events |
| `/psyche verbose` | Full detail: all eight intensities, logits and slow phases, homeostatic `S`, bridge runtime, events, resolved config, today's schedule |
| `/psyche mood` | All eight emotion intensities, sleepiness, friction |
| `/psyche mood reset` | Reset the dynamic core to template defaults |
| `/psyche schedule` | Today's schedule |
| `/psyche help` | Command list |

The command uses the same whitelist gate as the tools.

---

## 6. Model tools

| Tool | Purpose |
| --- | --- |
| `psyche_feel` | Report a genuine mood change. `deltas` holds at most three changed emotions in −1..1. It submits an `affectDelta` input through the facade; the wheel coupling eases opposites and lifts neighbours. No `calm`, sleepiness or friction key. |
| `psyche_schedule_set` / `psyche_schedule_query` | Maintain and query the schedule (weekly or one-off). `scope=global` writes the shared master schedule. An active slot with “sleep” in its title maps to the sleep mode; `sleepinessRate` is retained only as a legacy display hint. `voiceGain` / `stickerGain` are rendering-only. |
| `psyche_event_set` / `psyche_event_query` | Maintain and query cron events. `emotionDelta` takes at most three Plutchik ids and becomes an `affectDelta`; positive `sleepinessDelta` becomes a `dose`, negative becomes a wake zeitgeber. Cron order is `minute hour day-of-month month day-of-week` (dow 1-7, 1=Monday, mutually exclusive with day-of-month). |
| `psyche_config_set` / `psyche_config_query` | Change and inspect safe settings. `scope=global` writes shared new-agent defaults. Unknown keys, non-finite numbers and direct state writes are rejected; declared model ranges are sanitized by the core. `config_query` reports the effective Big Five profile, CoreConfig and resolved rates. |
| `psyche_state_reset` | Reset all dynamic state or one subsystem: emotions, sleepiness, friction, schedule, events, config. |

The one thing tools can never change is the whitelist.

---

## 7. Configuration

### 7.1 Host fields

| Field | Default | Meaning |
| --- | --- | --- |
| `whitelist` | `[]` | Agent ids that get the state (max 10) |
| `allSessions` | `false` | `true` = all agents, ignore the whitelist |
| `timezone` | system timezone | IANA timezone for schedule, cron, PRC hour and time labels |
| `injectionMode` | `standard` | Prompt tier: `lean` (1200 chars) / `standard` (2400) / `max` (6000). Global-only. |
| `refreshMinutes` | `5` | Rounding bucket for the displayed time label (display only) |
| `initialSleepiness` | `0` | Starting homeostatic `S` for new agents; `state_reset` restores it |
| `randomEventsEnabled` | `true` | Master switch for random events |
| `voiceOutput` / `stickersOutput` | `false` | Enable the per-6-message send hints |

### 7.2 Scientific core fields

Legacy names `persona`, `affectCfg`, `sleepinessCfg` and `irritationCfg` are renamed at the host boundary
and are not valid model-patch keys.

| Field | Default | Meaning |
| --- | --- | --- |
| `personality` | `balanced` | Big Five profile name or five-dimension vector in −1..1 |
| `dynamics.<emotion>.baseline` | see below | Resting intensity in (0,1); independent, not normalized |
| `dynamics.<emotion>.halfLifeHours` | see below | Slow half-life; scales both decay phases |
| `affect.coupling` | `0.6` | Off-diagonal scale of the wheel kernel `cos(θᵢ−θⱼ)`; 0 = independent, 1 = full wheel |
| `affect.fastWeight` | `0.72` | Fraction of a pulse routed to the fast phase |
| `affect.fastRatio` / `slowRatio` | `0.18` / `3.5` | Direct half-life multipliers; fast < 1 < slow |
| `affect.gain` | `1.2` | Logit shift per fully damped pulse; **does not** control mood projection |
| `affect.dampK` | `2.5` | `tanh` damping coefficient |
| `affect.driftPerHour` | ≈`1.134` | Linear mood-decline slope per quiet hour (Jangraw 2023) |
| `affect.moodRecovery` | `0.18` | Signed-valence drive's pull on mood drift |
| `affect.driftGain` | `1.2` | Read-out gain of mood drift on valence, separate from `gain` |
| `sleep.ceiling` / `floor` | `100` / `0` | Homeostatic asymptotes |
| `sleep.tauWake` / `tauSleep` | `18.2` / `4.2` | Daan/Beersma/Borbély time constants in hours |
| `sleep.circadianAmplitude` | `8` | Alerting amplitude in pressure points |
| `sleep.alertPeakHour` | `17` | Local hour of circadian **alerting** peak; sleepiness troughs 12 h later |
| `sleep.fatigueRates.*` | text/voice `0.02`, sticker `0.01`, media `0.5` | Points per output unit added to `S` |
| `friction.halfLifeHours` | `4.5` | Friction decay half-life |
| `friction.saturationScale` | `100` | Saturation scale in points |
| `friction.rates.*` | text/voice `0.05`, sticker `0.02`, media `1` | Friction points per output unit |

Default baselines: joy .14 · trust .16 · fear .10 · surprise .12 · sadness .10 · disgust .09 · anger .09 · anticipation .13.

Default half-lives in hours: surprise 0.20 · fear 0.50 · disgust 0.60 · anger 1.20 · joy 1.50 · anticipation 3.00 · trust 6.00 · sadness 8.00. The **ordering** follows Scherer & Wallbott 1994 and Verduyn 2009; absolute hours are scaled for a conversational clock.

### 7.3 Personality

`personality` is a parameter preset, not extra state and not a personality “type”. Supply a profile name
or a raw Big Five vector; explicit group fields in the same patch override it. Switching it does not
touch current logits, slow phases, `S` or friction — existing state simply relaxes toward the new baseline.

| Profile | O | C | E | A | N | Character |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `balanced` | 0 | 0 | 0 | 0 | 0 | Neutral reference |
| `resilient` | .3 | .7 | .5 | .4 | −.8 | Positive, slow to destabilize |
| `reactive` | .2 | −.4 | .3 | −.3 | .9 | High negative reactivity |
| `steady` | −.2 | .8 | .1 | .6 | −.4 | Consistent, low noise |
| `sensitive` | .8 | −.2 | −.3 | .7 | .6 | Open and affect-sensitive |

```json
{ "personality": "reactive" }
```

```
psyche_config_set({ "scope": "agent", "patch": { "personality": "reactive" } })
psyche_config_set({ "scope": "agent", "patch": { "affect": { "gain": 1.5 } } })
```

Directional mapping: Extraversion raises pleasant baselines, Neuroticism raises unpleasant baselines and
slows recovery, Agreeableness mildly biases trust/anger. Sleep time constants are species-typical and are
**not** reparameterized by personality. Exact coefficients are engineering calibrations, clearly separated
from the empirical directions in `src/core/config.ts`.

---

## 8. Architecture and model in detail

### 8.1 One transition per turn

Every state change goes through the facade:

```
host turn → PsycheInput[] → adapt() → one core.step() → frozen BridgeOutput → renderer
```

`advance()` is the only host-callable transition. It applies the three gates, optionally shifts the
circadian peak on a **copy** of the config, runs `step()` once, adds display-only masking, and freezes the
snapshot. `before_prompt_build`, `agent_end`, `/psyche` and tools all use it. Hooks never call `step()`.

### 8.2 The input contract (`PsycheInput`)

| Kind | Payload | Scientific role |
| --- | --- | --- |
| `affectDelta` | discrete Plutchik deltas + `source` | Lossless path for `psyche_feel` and cron deltas; bypasses Russell projection. |
| `affect` | momentary `valence`, `arousal`, optional `labels` | Event-contingent EMA (Stone & Shiffman 1994). Coordinates are primary; labels only restrict projection. |
| `retrospective` | `peak`, `end`, `window`, `valence` | Peak-end rule (Kahneman 2000): only `(peak+end)/2` survives, down-weighted by 0.5; duration is **not** used as a weight. |
| `zeitgeber` | `light` / `exercise` / `meal` / `social` / `sleep` / `wake`, intensity | Phase and alerting are separate channels; sleep/wake set the interval mode. |
| `dose` | non-negative `sleep` / `friction` points | One-shot homeostatic or friction input. |
| `output` | `runId`, text/voice/sticker/media counts | The only state-closing feedback from outputs. No semantic content returns. |
| `regulation` | `reappraisal` / `suppression` | Expression-layer only; never becomes a core event. |

There is deliberately **no text→emotion inference**: incremental affect is near-unpredictable from message
text, so the host may not invent deltas from conversation content.

Three gates in `adapt()`:

1. **Event normalization** — momentary vs retrospective reports are kept distinct.
2. **Habituation** — repeated same-emotion responses within 2 h scale by `ρ^(n−1)` with ρ=0.6; a turn
   spanning more than one distinct emotion is exempt. Coefficients are engineering calibrations.
3. **Time dual channel** — zeitgebers move circadian phase through a PRC anchored at the core-body-
   temperature nadir (05:00): before nadir delays, after advances. Weights are light 1, exercise .6,
   meal .3, social .2; accumulated offset is bounded to ±4 h. Light/exercise/meal also apply an immediate
   negative masking correction to displayed sleepiness only (max 8 points). `S` is never written by this
   channel, preserving core semigroup law.

### 8.3 Emotions — geometry, decay and readout

Each emotion has a measured Russell coordinate `(valence, arousal)`. Valence and arousal are orthogonal;
PA/NA is the same plane rotated 45°, which is why pleasant and unpleasant emotions can coexist.

Fast/slow deviation from a static baseline:

```
fᵢ = lᵢ − logit(bᵢ) − sᵢ
λ_fast = ln2 / (hᵢ · fastRatio),   λ_slow = ln2 / (hᵢ · slowRatio)
fᵢ ← relax(fᵢ, 0, λ_fast, Δt),   sᵢ ← relax(sᵢ, 0, λ_slow, Δt)
lᵢ ← clamp(logit(bᵢ) + fᵢ + sᵢ, −30, 30)
```

Each pulse is damped **independently**:

```
g(u) = tanh(k·u) / tanh(k),   u ∈ [−1,1]
Wᵢᵢ = 1,  Wᵢⱼ = coupling · cos(θᵢ − θⱼ)   (i ≠ j)
Δlⱼ = gain · g(uᵢ) · Wᵢⱼ,   Δsⱼ = (1 − fastWeight) · Δlⱼ
```

The cos kernel is a smooth heuristic from wheel distance, **not** a measured co-occurrence matrix. At most
three strongest damped pulses are accepted per turn, with one global cap. Adjacent emotions lift each
other; opposites suppress; κ<1 permits bittersweet states.

Mood drift is linear and bounded, and is a readout projection only — never a changing logit baseline:

```
drift ← clamp(drift − driftPerHour·Δt, −1, 0)
drift ← clamp(drift + moodRecovery · Σ g(uᵢ)·valenceᵢ, −1, 0)
intensityᵢ = sigmoid(lᵢ + driftGain · drift · valenceᵢ)
```

Signed valence matters: pleasant events lift mood, unpleasant events depress it, and relieving an
unpleasant emotion lifts it. Keeping drift out of the logits preserves the exact semigroup property.

`coreAffect` is the intensity-weighted circumplex centroid, mean-centered by the unweighted mean of the
eight measured positions. There is no extra V-shape term and no ad-hoc offset.

### 8.4 Sleepiness — two-process model

```
S ← relax(S, target, 1/τ, Δt)
target = ceiling when awake, floor when asleep; τ = τwake or τsleep
sleepiness = clamp(S − circadianAmplitude · cos(2π(hour − alertPeakHour)/24), floor, ceiling)
displaySleepiness = clamp(sleepiness + masking, floor, ceiling)
```

Positive `output`/`dose` points enter through `saturate(S, dose, ceiling, ceiling − floor)`. Masking is
display-only. A schedule slot titled with “sleep” switches the whole interval to the asleep law before
drift is applied.

### 8.5 Friction

```
friction ← relax(friction, 0, ln2 / halfLifeHours, Δt)
friction ← saturate(friction, dose, 100, saturationScale)
```

It approaches 100 asymptotically and never overshoots. The injected `Friction:` line appears only at ≥15.

### 8.6 Persistence and migration

Agent state is **v4** and lives at `agent:<agentId>` in the host's keyed store:

```
AgentState = { version: 4, core: CoreState, bridge: BridgeRuntimeState, ... }
```

Writes are cached, coalesced and serialized per agent; `agent_end` waits for the final write. Run ids are
claimed atomically and persisted. v2/v3 core records are migrated by the core sanitizer; records without
a core object are treated as new agents. The bridge runtime stores circadian phase and habituation counts
so gates survive restarts.

---

## 9. The injected prompt

All model-facing static text lives in `src/messages.ts`. `src/injection.ts` only renders the frozen
`BridgeOutput`; it never advances state and never re-derives intensity from logits.

```text
<psyche-flow>

<tier-specific trust guard>

<data>
It is <weekday> <HH:mm> (<timezone>). Activity: <activity line>

Today: <event text>; …

Next: <schedule line>; …
</data>

Mood: <top emotions ≥22%, at most three, or "calm">

Friction: <mild | noticeable | strong | high>.        (only when ≥15)

<energy line> <behavior suffix>[ <send-quota hint>]
</psyche-flow>
```

- Only the inner `<data>` wrapper is disowned by the guard; mood, friction and behavior lines are the
  agent's own state. Every tier ends with the high-risk terminal-command override.
- Free text inside `<data>` is HTML-escaped, so a schedule note or event text containing a close tag
  cannot escape the region.
- `regulation` changes only the behavior suffix (`reappraisal` → even-handed; `suppression` → restrained).
- Over the tier's character ceiling, data shrinks first — schedule, then events, then time/activity.
  Mood, friction and instructions drop whole. The skeleton never truncates; it fails closed.
- Voice/sticker hints are deterministic tendency scores mapped to a 0..6 quota in a six-message window.
  They are hints, not commands.

---

## 10. Verification

```bash
npm run verify                        # build + all unit tests (149 tests)
node scripts/register-smoke.mjs       # verify the registered hooks and tools
openclaw plugins inspect psyche-flow --runtime --json
```

`inspect` should show `hookNames` containing `before_prompt_build` and `agent_end`, plus the eight tool
names. The suite includes core invariants (semigroup, bounds, determinism, fuzz), bridge gates, v4 state
migration and manifest alignment.

---

## 11. Troubleshooting

| Symptom | Fix |
| --- | --- |
| No injection, no tools | Agent not whitelisted: add its id to `whitelist`, or set `allSessions: true` |
| Gateway won't start, `Plugin entry is outside its captured source package` | Install the packed artifact, not `--link` |
| Hooks not active | Grant `allowPromptModification` and `allowConversationAccess` |
| Settings panel is empty | Check `inspect` for `configSchema`; reinstall if absent |
| Code changes have no effect | Rebuild, repack and reinstall |
| `psyche_config_set` rejects my patch | Old field names and direct state writes are gone; use `personality/affect/sleep/friction` and `psyche_feel` |
| `scope=global` rejected | Agent not whitelisted — the whitelist is the only gate |

---

## License

MIT — see [LICENSE](LICENSE). Author [aaaLittleCloud](https://github.com/aaaLittleCloud/openclaw-psyche-flow).
