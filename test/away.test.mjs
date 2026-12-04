// Exercise the real away.js over a driven event bus.
//
// The guards are the feature, so the tests are mostly "did it correctly refuse
// to do something": a busy session, a pending permission, a quota hold, an
// archived session, a child session, a transcript with no answer to continue
// from, the per-session cap, the hourly budget, the cooldown, the kill switch.
// Then the things it must do: settle, send, rotate the prompt, persist.
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const { createAway } = await import(new URL("../src/away.js", import.meta.url).href)

let failures = 0
function check(name, ok, detail = "") {
  if (ok) console.log(`  ok   ${name}`)
  else {
    failures++
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeBus() {
  const queue = []
  const waiters = []
  return {
    push(event) {
      const waiter = waiters.shift()
      if (waiter) waiter(event)
      else queue.push(event)
    },
    async *subscribe() {
      for (;;) {
        if (queue.length) yield queue.shift()
        else yield await new Promise((resolve) => waiters.push(resolve))
      }
    },
  }
}

function harness({ conf = {}, ledger, directory, lastTypes = ["assistant"], session = {} } = {}) {
  const store = new Map()
  store.set("bench.away", {
    enabled: true,
    settleMs: 20,
    cooldownMs: 0,
    failureBackoffMs: 0,
    ...conf,
  })
  if (ledger) store.set("bench.away.ledger", ledger)

  const prompts = []
  const logs = []
  const state = {
    perms: [],
    session: { sessionID: "s1", archived: false, ...session },
    types: [...lastTypes],
    blocked: false,
    failSend: false,
    contexts: 0,
    list: undefined,
  }

  const ctx = {
    location: directory ? { directory } : undefined,
    storage: {
      get: async (key) => store.get(key),
      set: async (key, value) => void store.set(key, value),
    },
    permission: { list: async () => state.perms },
    session: {
      get: async (args) => ({ ...state.session, sessionID: args?.sessionID || state.session.sessionID }),
      list: async () => state.list,
      context: async () => {
        state.contexts++
        return state.types.map((type, index) => ({ id: `m${index}`, type, text: "x" }))
      },
      prompt: async (args) => {
        if (state.failSend) throw new Error("prompt refused")
        prompts.push(args)
      },
    },
    event: { subscribe: makeBus().subscribe },
  }
  const bus = makeBus()
  ctx.event.subscribe = bus.subscribe

  const away = createAway(ctx, (line) => logs.push(line), () => state.blocked)
  return { away, bus, prompts, logs, state, store }
}

const idle = (sessionID) => ({ type: "session.idle", data: { sessionID } })
const started = (sessionID) => ({ type: "session.execution.started", data: { sessionID } })

console.log("=== defaults and storage ===")
{
  const h = harness()
  const dispose = await h.away.install()
  const snap = h.away.snapshot()
  check("on by default", snap.enabled === true)
  check("no sends yet", snap.sends === 0, String(snap.sends))
  check("per-session cap", snap.maxPerSession === 250, String(snap.maxPerSession))
  check("hourly budget", snap.maxPerHour === 120, String(snap.maxPerHour))
  check("kill switch clear", snap.kills === false)
  dispose()
}

console.log("=== idle sends after the settle ===")
{
  const h = harness()
  const dispose = await h.away.install()
  h.bus.push(idle("s1"))
  await sleep(70)
  check("one prompt", h.prompts.length === 1, String(h.prompts.length))
  check("first prompt is continue", h.prompts[0]?.text === "continue", h.prompts[0]?.text)
  check("targets the idle session", h.prompts[0]?.sessionID === "s1", h.prompts[0]?.sessionID)
  check("counted", h.away.snapshot().sends === 1, String(h.away.snapshot().sends))
  dispose()
}

console.log("=== switched off sends nothing ===")
{
  const h = harness({ conf: { enabled: false } })
  const dispose = await h.away.install()
  h.bus.push(idle("s1"))
  await sleep(70)
  check("no prompt while off", h.prompts.length === 0)
  const on = h.away.enable()
  check("enable reports on", on.enabled === true)
  h.bus.push(idle("s1"))
  await sleep(70)
  check("prompt after enable", h.prompts.length === 1, String(h.prompts.length))
  dispose()
}

console.log("=== the busy latch ===")
{
  const h = harness()
  const dispose = await h.away.install()
  h.bus.push(started("s1"))
  h.bus.push(idle("s1"))
  await sleep(70)
  check("no send while execution runs", h.prompts.length === 0)
  h.bus.push({ type: "session.execution.succeeded", data: { sessionID: "s1" } })
  h.bus.push(idle("s1"))
  await sleep(70)
  check("send once it finishes", h.prompts.length === 1, String(h.prompts.length))
  dispose()
}

console.log("=== a start inside the settle window cancels the timer ===")
{
  const h = harness({ conf: { settleMs: 120 } })
  const dispose = await h.away.install()
  h.bus.push(idle("s1"))
  h.bus.push(started("s1"))
  await sleep(180)
  check("nothing sent", h.prompts.length === 0, String(h.prompts.length))
  dispose()
}

console.log("=== guard: a pending permission wins ===")
{
  const h = harness()
  const dispose = await h.away.install()
  h.state.perms = [{ id: "perm-1" }]
  h.bus.push(idle("s1"))
  await sleep(70)
  check("no prompt over a permission", h.prompts.length === 0)
  check("note names it", h.logs.some((l) => l.includes("permission request is waiting")), JSON.stringify(h.logs))
  dispose()
}

console.log("=== guard: the quota hold outranks everything ===")
{
  const h = harness()
  const dispose = await h.away.install()
  h.state.blocked = true
  h.bus.push(idle("s1"))
  await sleep(70)
  check("no prompt while held", h.prompts.length === 0)
  check("note names the hold", h.logs.some((l) => l.includes("quota hold owns")), JSON.stringify(h.logs))
  dispose()
}

console.log("=== guard: archived and child sessions ===")
{
  const h = harness({ session: { archived: true } })
  const dispose = await h.away.install()
  h.bus.push(idle("s1"))
  await sleep(70)
  check("archived is left alone", h.prompts.length === 0)
  dispose()
}
{
  const h = harness({ session: { parentID: "parent-1" } })
  const dispose = await h.away.install()
  h.bus.push(idle("s1"))
  await sleep(70)
  check("child session is left alone", h.prompts.length === 0)
  dispose()
}

console.log("=== the stall guard: no answer to continue from ===")
{
  const h = harness({ conf: { stallLimit: 2 }, lastTypes: ["user"] })
  const dispose = await h.away.install()
  for (let attempt = 0; attempt < 3; attempt++) {
    h.bus.push(idle("s1"))
    await sleep(60)
  }
  check("never sent", h.prompts.length === 0, String(h.prompts.length))
  check("stall counted", h.logs.some((l) => l.includes("(1/2)")), JSON.stringify(h.logs))
  const snap = h.away.snapshot()
  check("marked stuck", snap.stuck.includes("s1"), JSON.stringify(snap.stuck))
  check("stuck stops the work", h.logs.some((l) => l.includes("stuck")), JSON.stringify(h.logs))
  h.bus.push(idle("s1"))
  await sleep(60)
  check("no further attempts", h.logs.filter((l) => l.includes("no assistant reply")).length === 1, JSON.stringify(h.logs))
  check("stuck note fires once", h.logs.filter((l) => l.includes("leaving it alone")).length === 1, JSON.stringify(h.logs))
  dispose()
}

console.log("=== sweep after a restart ===")
{
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000
  const h = harness({ ledger: { sessions: { stuck: { sends: 4, stuck: true } }, sends: [] } })
  h.state.list = [
    { id: "old", updatedAt: dayAgo },
    { id: "arch", updatedAt: Date.now() - 5 * 60 * 1000, archived: true },
    { id: "kid", updatedAt: Date.now() - 5 * 60 * 1000, parentID: "p" },
    { id: "hot", updatedAt: Date.now() },
    { id: "stuck", updatedAt: Date.now() - 5 * 60 * 1000 },
    { id: "fresh", updatedAt: Date.now() - 5 * 60 * 1000 },
  ]
  const dispose = await h.away.install()
  await sleep(80)
  check("one session considered", h.prompts.length === 1, String(h.prompts.length))
  check("the fresh one", h.prompts[0]?.sessionID === "fresh", h.prompts[0]?.sessionID)
  check("a just-touched session is skipped", !h.prompts.some((p) => p.sessionID === "hot"))
  check("sweep noted", h.logs.some((l) => l.includes("considered 1 idle session")), JSON.stringify(h.logs))
  dispose()
}

console.log("=== a synthetic trailer still reads as the assistant ===")
{
  const h = harness({ lastTypes: ["assistant", "synthetic"] })
  const dispose = await h.away.install()
  h.bus.push(idle("s1"))
  await sleep(70)
  check("sent", h.prompts.length === 1, String(h.prompts.length))
  dispose()
}

console.log("=== cap per session ===")
{
  const h = harness({ conf: { maxPerSession: 2 } })
  const dispose = await h.away.install()
  for (let attempt = 0; attempt < 4; attempt++) {
    h.bus.push(idle("s1"))
    await sleep(60)
  }
  check("only the cap went out", h.prompts.length === 2, String(h.prompts.length))
  check("notes the stop", h.logs.some((l) => l.includes("spent its 2 sends")), JSON.stringify(h.logs))
  dispose()
}

console.log("=== hourly budget ===")
{
  const hourAgo = Date.now() - 61 * 60 * 1000
  const recent = Array.from({ length: 2 }, () => Date.now())
  const h = harness({ conf: { maxPerHour: 2 }, ledger: { sessions: {}, sends: [...recent, hourAgo] } })
  const dispose = await h.away.install()
  h.bus.push(idle("s1"))
  await sleep(70)
  check("budget refuses the send", h.prompts.length === 0, String(h.prompts.length))
  check("stale entries pruned first", h.away.snapshot().hourSpent === 2, String(h.away.snapshot().hourSpent))
  check("note names the budget", h.logs.some((l) => l.includes("120/h") || l.includes("2/h")), JSON.stringify(h.logs))
  dispose()
}

console.log("=== cooldown ===")
{
  const h = harness({ conf: { cooldownMs: 250 } })
  const dispose = await h.away.install()
  h.bus.push(idle("s1"))
  await sleep(60)
  h.bus.push(idle("s1"))
  await sleep(60)
  check("second send is inside the cooldown", h.prompts.length === 1, String(h.prompts.length))
  await sleep(220)
  h.bus.push(idle("s1"))
  await sleep(60)
  check("after the cooldown it sends", h.prompts.length === 2, String(h.prompts.length))
  dispose()
}

console.log("=== prompt rotation ===")
{
  const h = harness({ conf: { prompts: ["continue", "next thing"], cooldownMs: 0 } })
  const dispose = await h.away.install()
  for (let attempt = 0; attempt < 4; attempt++) {
    h.bus.push(idle("s1"))
    await sleep(60)
  }
  const texts = h.prompts.map((p) => p.text)
  check("alternates", texts[0] === "continue" && texts[1] === "next thing", JSON.stringify(texts))
  check("wraps around", texts[2] === "continue" && texts[3] === "next thing", JSON.stringify(texts))
  dispose()
}

console.log("=== kill switch file ===")
{
  const directory = mkdtempSync(path.join(os.tmpdir(), "away-"))
  mkdtempSync(path.join(directory, ".opencode-"))
  const h = harness({ directory })
  const dispose = await h.away.install()
  h.bus.push(idle("s1"))
  await sleep(60)
  check("sends while the file is absent", h.prompts.length === 1, String(h.prompts.length))

  writeFileSync(path.join(directory, ".away.off"), "stop")
  h.bus.push(idle("s1"))
  await sleep(60)
  check("stops once the file exists", h.prompts.length === 1, String(h.prompts.length))
  check("snapshot reports it", h.away.snapshot().kills === true)
  check("note names the file", h.logs.some((l) => l.includes("kill switch")), JSON.stringify(h.logs))
  dispose()
  rmSync(directory, { recursive: true, force: true })
}

console.log("=== a failed send backs off ===")
{
  const h = harness({ conf: { failureBackoffMs: 1000 } })
  const dispose = await h.away.install()
  h.state.failSend = true
  h.bus.push(idle("s1"))
  await sleep(60)
  check("noted", h.logs.some((l) => l.includes("send failed")), JSON.stringify(h.logs))
  h.state.failSend = false
  h.bus.push(idle("s1"))
  await sleep(60)
  check("backing off blocks the next attempt", h.prompts.length === 0, String(h.prompts.length))
  check("snapshot carries the wait", h.away.snapshot().backoffMs > 0, String(h.away.snapshot().backoffMs))
  dispose()
}

console.log("=== a failed execution opens the same backoff ===")
{
  const h = harness({ conf: { failureBackoffMs: 1000 } })
  const dispose = await h.away.install()
  h.bus.push({ type: "session.execution.failed", data: { sessionID: "s1" } })
  h.bus.push(idle("s1"))
  await sleep(60)
  check("no send right after a failure", h.prompts.length === 0, String(h.prompts.length))
  dispose()
}

console.log("=== the ledger survives a restart ===")
{
  const h = harness()
  const dispose = await h.away.install()
  h.bus.push(idle("s1"))
  await sleep(60)
  dispose()
  const saved = h.store.get("bench.away.ledger")
  check("sends persisted", Array.isArray(saved.sends) && saved.sends.length === 1, JSON.stringify(saved.sends))
  check("session counter persisted", saved.sessions.s1?.sends === 1, JSON.stringify(saved.sessions))

  const again = harness({ ledger: saved })
  const disposeAgain = await again.away.install()
  check("second install sees the spend", again.away.snapshot().sends === 1, String(again.away.snapshot().sends))
  check("and the hourly count", again.away.snapshot().hourSpent === 1, String(again.away.snapshot().hourSpent))
  disposeAgain()
}

console.log("=== configure is additive and typed ===")
{
  const h = harness()
  const dispose = await h.away.install()
  const snap = h.away.configure({ maxPerSession: 7, cooldownMs: "nope", nonsense: 1 })
  check("integer applied", snap.maxPerSession === 7, String(snap.maxPerSession))
  check("wrong type ignored", snap.cooldownMs === 0, String(snap.cooldownMs))
  const withPrompts = h.away.configure({ prompts: ["go"] })
  check("prompts replaced", h.prompts.length === 0 && withPrompts.enabled === true)
  h.bus.push(idle("s1"))
  await sleep(60)
  check("new prompt used", h.prompts[0]?.text === "go", h.prompts[0]?.text)
  dispose()
}

console.log("=== dispose stops the loop ===")
{
  const h = harness()
  const dispose = await h.away.install()
  dispose()
  h.bus.push(idle("s1"))
  await sleep(70)
  check("no send after dispose", h.prompts.length === 0)
}

console.log()
console.log(`failures: ${failures}`)
process.exit(failures ? 1 : 0)
