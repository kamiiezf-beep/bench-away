# bench-away

Unattended continuation for [OpenCode](https://opencode.ai) sessions.

A turn ends, the window sits idle, nobody is at the keyboard — away mode sends
the next short prompt so the work keeps moving. It runs by itself, for hours,
across limit resets. No arming, no "continue" typed by hand.

This is a module of the `bench` plugin (the server half that lives in
`~/.config/opencode/plugins/bench`), published here because it is the piece that
makes the rest of the bench autonomous.

## What it does

- Watches `session.idle` and sends a rotating prompt: mostly `continue`, with
  every eighth one telling the model to start the next unfinished thing.
- Sweeps once at load. A restart leaves sessions idle with nobody to wake them;
  anything touched in the last six hours and quiet for two minutes is considered
  once.
- Waits out a settle window first (6 s by default) so a fast follow-up message
  cancels the send instead of racing it.
- Knows when a limit reset is in progress and leaves that session alone until
  the refill instant, instead of burning the wake-up on a wall.
- Persists its ledger to storage, so a server restart does not reset the spend.
- Has a file kill switch: create `.opencode/away.off` in the project and it
  stops on the next idle.

## What it refuses to do

These are the guards, ordered cheapest first. Each one has a test.

| Situation | Behaviour |
| --- | --- |
| Switched off, or `.opencode/away.off` exists | does nothing |
| The quota module is holding this session for a refill | does nothing |
| An execution is already running | does nothing |
| A permission request is waiting | does nothing |
| The session is archived, a child, or a fork | does nothing |
| The cooldown since the last send has not passed | does nothing |
| The per-session cap or hourly budget is spent | does nothing |
| The transcript does not end in an assistant message | does nothing |

That last one is the important one. After a prompt is sent, the transcript ends
in a user message until the assistant answers. If the assistant never answers —
a dead provider, an interruption — the next idle finds a user message last and
sends nothing. Three of those in a row and the session is marked stuck and left
alone for good, so a broken model cannot spin forever.

## Defaults

| Setting | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Away mode is on at load. |
| `settleMs` | `6000` | Grace period after idle before sending. |
| `cooldownMs` | `30000` | Minimum gap between any two sends. |
| `maxPerSession` | `250` | Send budget per session. |
| `maxPerHour` | `120` | Global send budget per rolling hour. |
| `stallLimit` | `3` | Consecutive no-answer idles before a session is parked. |
| `failureBackoffMs` | `90000` | Pause after a failed send or a failed execution. |
| `sweepWindowMs` | `21600000` | On load, consider sessions touched within six hours. |
| `sweepMinIdleMs` | `120000` | Skip sessions touched more recently than this — probably mid-turn. |
| `sweepMax` | `20` | Cap on sessions considered by the startup sweep. |
| `prompts` | 8 strings | Rotation; six `continue`, one "start the next one", one "pick the most valuable unfinished thing". |

## Install

Copy the module into the bench plugin and wire it in `src/server.js`:

```js
import { createAway } from "./away.js"

const away = createAway(ctx, record, quota.blocked)
// ...
await away.install()
```

Then expose it over RPC if you want it in a UI:

```js
async awayOn() { return away.enable() },
async awayOff() { return away.disable() },
async awayConfigure(input) { return away.configure(input) },
```

`blocked` is a function that answers "is the quota module holding this session?"
— pass `() => false` if the host has no quota module. `record` is a one-line log
sink.

## API

| Method | Returns | Notes |
| --- | --- | --- |
| `install()` | dispose function | Loads stored config and ledger, starts the event loop. |
| `snapshot()` | object | `enabled`, `kills`, `sessions`, `sends`, `stuck`, `hourSpent`, `maxPerSession`, `maxPerHour`, `cooldownMs`, `lastSendAt`, `backoffMs`. |
| `enable()` / `disable()` | snapshot | Also clears the stuck flags on enable. |
| `configure(patch)` | snapshot | Only known keys, only matching types. `prompts` must be a non-empty string array. |
| `fire(sessionID)` | promise | Runs every guard for one session now. The event loop calls this; tests use it directly. |

## Run the tests

```
node test/away.test.mjs
```

23 blocks, no dependencies, under three seconds. They drive the real module over
a fake event bus and a fake storage: the busy latch, settle cancellation,
permission guard, quota hold, archived and child sessions, stall detection, the
synthetic trailer, both budgets, cooldown, prompt rotation, the kill file, send
failure, execution failure, persistence across a restart, typed configuration,
and dispose.

## Kill switch

```
New-Item -ItemType File -Force .opencode\away.off
```

Delete the file to let it run again. The switch is checked on every idle, so it
works without restarting the server — and from another shell or a phone.
