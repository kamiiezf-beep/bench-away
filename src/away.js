// Away mode — the unattended driver.
//
// `resume.js` continues a session somebody explicitly armed. This is the other
// half: it decides *which* sessions to keep going, keeps going for hours, and
// knows when to stop. Nothing here needs a human in front of the screen.
//
// The design constraint is that an unattended loop which guesses wrong is worse
// than no loop at all. So the guards are ordered cheapest-and-hardest first:
//
//   1. switched off, or the kill-switch file exists;
//   2. the quota hold owns this session (continuing would spend the wake-up);
//   3. the execution latch says work is already running;
//   4. a permission request is waiting, or the session is archived / a child;
//   5. the cooldown since the last send has not passed;
//   6. the per-session or per-hour budget is spent;
//   7. the last message is not the assistant's.
//
// Rule 7 is the one that stops a loop that has gone bad. After a prompt is sent
// the transcript ends in a user message until the assistant answers. If the
// assistant never answers — a failure, an interruption, a dead provider — the
// next idle finds a user message last and does nothing. Three of those in a row
// and the session is marked stuck and left alone for good. That is why a broken
// model cannot spin here forever.
//
// State is persisted, so a server restart does not reset the ledger and start
// spending again.

import { existsSync } from "node:fs"
import path from "node:path"

const CONF_KEY = "bench.away"
const LEDGER_KEY = "bench.away.ledger"

// Most entries are "continue" on purpose: the array carries the cadence, so the
// ratio is readable instead of being arithmetic across three fields.
const DEFAULT_PROMPTS = [
  "continue",
  "continue",
  "continue",
  "continue, and if this task is done start the next one",
  "continue",
  "continue",
  "continue, and pick the most valuable thing that is still unfinished",
  "continue",
]

const DEFAULTS = {
  enabled: true,
  prompts: DEFAULT_PROMPTS,
  settleMs: 6_000,
  cooldownMs: 30_000,
  maxPerSession: 250,
  maxPerHour: 120,
  stallLimit: 3,
  // Rest seconds between a failure and the next attempt, so a provider blip
  // costs a pause rather than a spent send.
  failureBackoffMs: 90_000,
  // A server restart leaves sessions idle with nobody to wake them. On install,
  // sessions touched inside this window are considered once.
  sweepWindowMs: 6 * 60 * 60 * 1000,
  sweepMax: 20,
  // A session touched more recently than this is probably mid-turn; continuing
  // it would race the turn that is already running.
  sweepMinIdleMs: 2 * 60 * 1000,
}

const WATCHED = [
  "session.idle",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
]

const HOUR_MS = 60 * 60 * 1000
const KILL_FILES = [".opencode/away.off", ".away.off"]

export function createAway(ctx, record, blocked = () => false) {
  let conf = { ...DEFAULTS, prompts: [...DEFAULT_PROMPTS] }
  let ledger = { sessions: {}, sends: [] }
  let lastSendAt = 0
  let backoffUntil = 0
  let controller = null
  let disposed = false
  let killNoted = false
  const busy = new Set()
  const timers = new Map()

  const note = (text) => record?.(`[away] ${text}`)

  function persist() {
    void ctx.storage.set(CONF_KEY, { ...conf, prompts: [...conf.prompts] }).catch(() => {})
    void ctx.storage.set(LEDGER_KEY, ledger).catch(() => {})
  }

  function prune(now) {
    if (!Array.isArray(ledger.sends)) ledger.sends = []
    ledger.sends = ledger.sends.filter((at) => typeof at === "number" && now - at < HOUR_MS)
  }

  function entry(sessionID) {
    if (!ledger.sessions) ledger.sessions = {}
    const found = ledger.sessions[sessionID]
    if (found && typeof found === "object") return found
    const fresh = { sends: 0, lastAt: 0, stall: 0, stuck: false }
    ledger.sessions[sessionID] = fresh
    return fresh
  }

  // The panic switch. A file beats any button, because a person who wants the
  // loop to stop can create a file from a phone or another shell.
  function killed() {
    const directory = ctx.location?.directory
    if (!directory) return false
    return KILL_FILES.some((relative) => existsSync(path.join(directory, relative)))
  }

  function promptFor(count) {
    const list = Array.isArray(conf.prompts) && conf.prompts.length ? conf.prompts : DEFAULT_PROMPTS
    return list[count % list.length]
  }

  function clearTimer(sessionID) {
    const timer = timers.get(sessionID)
    if (timer) {
      clearTimeout(timer)
      timers.delete(sessionID)
    }
  }

  function lastMessageIsAssistant(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return false
    const last = messages[messages.length - 1]
    // A synthetic note is bookkeeping, not a turn; treat it as neutral so the
    // transcript can still end in the assistant's own text.
    if (last?.type === "synthetic") return messages.length > 1
    return last?.type === "assistant"
  }

  async function fire(sessionID) {
    if (disposed || !conf.enabled) return

    const now = Date.now()
    if (killed()) {
      note("kill switch file present — not sending")
      return
    }
    if (busy.has(sessionID)) return
    if (blocked(sessionID)) {
      note("skipped — the quota hold owns this session")
      return
    }
    if (now < backoffUntil) {
      note(`skipped — backing off for ${Math.ceil((backoffUntil - now) / 1000)}s`)
      return
    }
    if (now - lastSendAt < conf.cooldownMs) return

    prune(now)

    const state = entry(sessionID)
    if (state.stuck) return
    if (state.sends >= conf.maxPerSession) {
      note(`stopped — ${sessionID} spent its ${conf.maxPerSession} sends`)
      return
    }
    if (ledger.sends.length >= conf.maxPerHour) {
      note(`stopped — ${conf.maxPerHour}/h budget is spent`)
      return
    }

    try {
      const pending = await ctx.permission.list({ sessionID })
      if (Array.isArray(pending) && pending.length > 0) {
        note("skipped — a permission request is waiting")
        return
      }
    } catch {
      // A list that cannot be read is not proof that nothing is waiting, but it
      // is also not a reason to stall every session. Continue to the session
      // check, which is the load-bearing one.
    }

    try {
      const session = await ctx.session.get({ sessionID })
      if (!session) return
      if (session.archived) return
      if (session.parentID || session.parent || session.forkedFrom) {
        // Subagent sessions end constantly; continuing them would multiply.
        return
      }
    } catch (error) {
      note(`skipped — could not read the session: ${String(error?.message || error).slice(0, 120)}`)
      return
    }

    try {
      const messages = await ctx.session.context({ sessionID })
      if (!lastMessageIsAssistant(messages)) {
        state.stall = (state.stall || 0) + 1
        if (state.stall >= conf.stallLimit) {
          state.stuck = true
          note(`stuck — ${sessionID} ended ${state.stall} turns without an answer; leaving it alone`)
        } else {
          note(`skipped — ${sessionID} has no assistant reply to continue from (${state.stall}/${conf.stallLimit})`)
        }
        persist()
        return
      }
      state.stall = 0
    } catch (error) {
      note(`skipped — could not read the transcript: ${String(error?.message || error).slice(0, 120)}`)
      return
    }

    const text = promptFor(state.sends)
    lastSendAt = now
    state.sends += 1
    state.lastAt = now
    ledger.sends.push(now)

    try {
      await ctx.session.prompt({ sessionID, text })
      note(`sent "${text.length > 40 ? text.slice(0, 40) + "…" : text}" → ${sessionID} (${state.sends}/${conf.maxPerSession}, ${ledger.sends.length}/${conf.maxPerHour} this hour)`)
    } catch (error) {
      note(`send failed — ${String(error?.message || error).slice(0, 120)}`)
      backoffUntil = Date.now() + conf.failureBackoffMs
    }
    persist()
  }

  function consider(sessionID) {
    if (!conf.enabled || disposed) return
    if (killed()) {
      if (!killNoted) {
        killNoted = true
        note("kill switch file present — not sending")
      }
      return
    }
    killNoted = false
    const state = ledger.sessions?.[sessionID]
    if (state?.stuck) return
    if (timers.has(sessionID)) return
    const timer = setTimeout(() => {
      timers.delete(sessionID)
      void fire(sessionID)
    }, conf.settleMs)
    timers.set(sessionID, timer)
  }

  async function loop(signal) {
    try {
      for await (const event of ctx.event.subscribe({ types: WATCHED, signal })) {
        const sessionID = event?.data?.sessionID
        if (!sessionID) continue
        switch (event.type) {
          case "session.execution.started":
            busy.add(sessionID)
            clearTimer(sessionID)
            break
          case "session.execution.succeeded":
            busy.delete(sessionID)
            break
          case "session.execution.failed":
            busy.delete(sessionID)
            backoffUntil = Math.max(backoffUntil, Date.now() + conf.failureBackoffMs)
            break
          case "session.execution.interrupted":
            busy.delete(sessionID)
            break
          case "session.idle":
            consider(sessionID)
            break
        }
      }
    } catch {
      // Abort during unload is the normal end of this loop.
    }
  }

  async function install() {
    const savedConf = await ctx.storage.get(CONF_KEY)
    if (savedConf && typeof savedConf === "object") {
      conf = {
        ...DEFAULTS,
        ...savedConf,
        prompts: Array.isArray(savedConf.prompts) && savedConf.prompts.length ? savedConf.prompts : [...DEFAULT_PROMPTS],
      }
    }
    const savedLedger = await ctx.storage.get(LEDGER_KEY)
    if (savedLedger && typeof savedLedger === "object") {
      ledger = {
        sessions: savedLedger.sessions && typeof savedLedger.sessions === "object" ? savedLedger.sessions : {},
        sends: Array.isArray(savedLedger.sends) ? savedLedger.sends : [],
      }
      prune(Date.now())
    }

    controller = new AbortController()
    void loop(controller.signal)
    void sweep()
    note(`installed — ${conf.enabled ? "on" : "off"}, ${conf.maxPerSession}/session, ${conf.maxPerHour}/h`)
    return () => {
      disposed = true
      controller?.abort()
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
  }

  // The restart gap. Idle events only arrive while the server is listening, so a
  // session that went quiet before the last restart never gets considered again.
  // One listing at install closes that hole without replaying old history.
  async function sweep() {
    if (!conf.enabled || disposed) return
    if (typeof ctx.session?.list !== "function") return
    try {
      const list = await ctx.session.list({})
      if (!Array.isArray(list)) return
      const cutoff = Date.now() - conf.sweepWindowMs
      let seen = 0
      for (const item of list) {
        if (seen >= conf.sweepMax) break
        const sessionID = item?.id || item?.sessionID
        if (!sessionID) continue
        if (item.archived || item.parentID || item.parent) continue
        const touched = Number(item.updatedAt || item.time?.updated || item.createdAt || 0)
        if (touched && touched < cutoff) continue
        if (touched && Date.now() - touched < conf.sweepMinIdleMs) continue
        if (ledger.sessions?.[sessionID]?.stuck) continue
        seen += 1
        consider(sessionID)
      }
      if (seen) note(`sweep — considered ${seen} idle session(s) after the restart`)
    } catch (error) {
      note(`sweep skipped — ${String(error?.message || error).slice(0, 120)}`)
    }
  }

  function enable() {
    conf.enabled = true
    for (const state of Object.values(ledger.sessions || {})) state.stuck = false
    persist()
    note("on")
    return snapshot()
  }

  function disable() {
    conf.enabled = false
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    persist()
    note("off")
    return snapshot()
  }

  function configure(patch) {
    if (!patch || typeof patch !== "object") return snapshot()
    for (const [key, value] of Object.entries(patch)) {
      if (!(key in DEFAULTS)) continue
      if (key === "prompts") {
        if (Array.isArray(value) && value.length) conf.prompts = value.filter((item) => typeof item === "string" && item.trim())
        continue
      }
      if (typeof value === typeof DEFAULTS[key]) conf[key] = value
    }
    persist()
    note("configured")
    return snapshot()
  }

  function snapshot() {
    const sessions = Object.entries(ledger.sessions || {})
    return {
      enabled: conf.enabled,
      kills: killed(),
      sessions: sessions.length,
      sends: sessions.reduce((total, [, state]) => total + (Number(state?.sends) || 0), 0),
      stuck: sessions.filter(([, state]) => state?.stuck).map(([id]) => id),
      hourSpent: Array.isArray(ledger.sends) ? ledger.sends.length : 0,
      maxPerSession: conf.maxPerSession,
      maxPerHour: conf.maxPerHour,
      cooldownMs: conf.cooldownMs,
      lastSendAt,
      backoffMs: Math.max(0, backoffUntil - Date.now()),
    }
  }

  return { install, snapshot, enable, disable, configure, fire }
}
