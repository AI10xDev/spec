// Drives the real runner coordinator from a deterministic engine transport.
// Invoked only by the Playwright SSH fixture; never contacts a provider.
import { existsSync, watch } from "node:fs"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { coordinate, loadHandoff, permissions, POLICY_EXAMPLE, parsePolicy, saveBuilderSession, saveBuildResult, saveSessionRollover } from "../../script/spec-supervisor"
import type { Transport } from "../../script/spec-supervisor"

const [, , snapshotFile, scenario] = Bun.argv
if (scenario !== "resume" && scenario !== "stall") throw new Error("Unknown rollover fixture")
const directory = process.cwd()
const sessionFile = process.env.SPEC_BUILD_SESSION_FILE!
const resultFile = process.env.SPEC_BUILD_RESULT_FILE!
const previousSession = process.env.SPEC_BUILD_SESSION_ID || undefined
const original = process.env.SPEC_BUILD_ORIGINAL_SNAPSHOT_FILE
const snapshot = await readFile(original ?? snapshotFile, "utf8")
const feedback = original ? await readFile(snapshotFile, "utf8") : undefined
const instructions = await readFile(process.env.SPEC_BUILD_INSTRUCTIONS_FILE!, "utf8")
const handoff = await loadHandoff(process.env.SPEC_BUILD_HANDOFF_FILE!)
const base = parsePolicy(POLICY_EXAMPLE)
const policy = { ...base, maxTokens: 20, runTimeoutMs: 45_000, sessionRollover: { maxDepth: 10, maxTotalTokens: 10_000 } }
const agents = { builder: "fixture-integrator", supervisor: "fixture-advisor" }
const sol = "gpt-6.2-sol"
const astra = "gpt-6.2-astra"
const running = new Set<string>()
const roles = new Map<string, keyof typeof agents>()
let receive = (_event: unknown) => {}
let sequence = 0
let executing = 0

const event = (sessionID: string, type: string, data: Record<string, unknown> = {}) => {
  receive({ id: `event_${++sequence}`, type, data: { sessionID, ...data } })
}
const emitStep = (sessionID: string, result: string, finish: "stop" | "tool-calls") => {
  const role = roles.get(sessionID)!
  const assistantMessageID = `msg_fixture_${++sequence}`
  event(sessionID, "session.next.step.started", { assistantMessageID, agent: agents[role], model: { providerID: "azure", id: role === "supervisor" ? astra : sol } })
  const todos = role === "supervisor" ? [
    { content: "Review plan", status: "completed", priority: "high" },
  ] : [
    { content: "Check existing implementation", status: "completed", priority: "high" },
    { content: "Verify requested change", status: finish === "stop" ? "completed" : "pending", priority: "high" },
  ]
  event(sessionID, "todo.updated", { todos })
  event(sessionID, "session.next.text.ended", { assistantMessageID, text: result })
  event(sessionID, "session.next.step.ended", { assistantMessageID, finish, tokens: { input: 18, output: 3, reasoning: 0, cache: { read: 0, write: 0 } } })
  if (finish === "stop") running.delete(sessionID)
}

const transport: Transport = {
  async events(callback, signal) {
    receive = callback
    receive({ type: "server.connected", data: {} })
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
  },
  async request(route, body) {
    const data = body as { id?: string; agent?: string; prompt?: { text: string } } | undefined
    if (route.startsWith("/api/model?")) return { data: [sol, astra].map(id => ({ id, providerID: "azure", enabled: true, api: { id } })) }
    if (route.startsWith("/api/agent?")) return { data: Object.entries(agents).map(([role, id]) => ({ id, permissions: permissions(role as keyof typeof agents) })) }
    if (route === "/api/permission/saved") return { data: [] }
    if (route === "/api/session/active") return { data: Object.fromEntries([...running].map(id => [id, { type: "running" }])) }
    if (route === "/api/session" || /^\/api\/session\/ses_[^/]+$/.test(route)) {
      const id = data?.id ?? route.split("/").at(-1)!
      roles.set(id, data?.agent === agents.supervisor ? "supervisor" : "builder")
      return { data: { id, projectID: "fixture-project", location: { directory } } }
    }
    const sessionID = route.split("/")[3]
    if (route.endsWith("/agent") || route.endsWith("/model") || route.endsWith("/reply")) return undefined
    if (route.endsWith("/permission")) return { data: data ? { id: data.id, effect: "ask" } : [] }
    if (route.endsWith("/question")) return { data: [] }
    if (route.endsWith("/interrupt")) {
      running.delete(sessionID)
      return undefined
    }
    if (!route.endsWith("/prompt")) throw new Error(`Unexpected fixture route: ${route}`)
    const prompt = data?.prompt?.text ?? ""
    if (prompt.includes("Prior-output review is required before planning:"))
      throw new Error("Fixture received the old transcript-scan requirement")
    running.add(sessionID)
    event(sessionID, "session.next.prompted", { messageID: data!.id })
    if (roles.get(sessionID) === "supervisor") {
      if (prompt.includes("Stage scope for this invocation:"))
        throw new Error("Advisory received the executing stage's work instructions")
      emitStep(sessionID, "Fixture advisory: reviewed the approved handoff.", "stop")
      return { data: { id: data!.id, sessionID } }
    }
    executing++
    if (executing > 1 && (!prompt.includes("[✓] Check existing implementation") || prompt.includes("Prior completed lists are history")))
      throw new Error("Replacement did not receive the working checklist")
    if (executing === 1 && original && !prompt.includes("Address only the latest requested feedback"))
      throw new Error("Continuation was not scoped to the new feedback")
    if (executing === 1 || scenario === "stall") {
      if (executing > 3) throw new Error("Fixture dispatched a fourth Integrator session")
      emitStep(sessionID, "Fixture check completed; requested verification still pending.", "tool-calls")
    } else {
      // Let the browser see the rollover and finished advisory while this
      // executing session is still active, before returning its final report.
      const marker = path.join(process.env.HOME!, "finish-rollover")
      const finish = () => {
        if (running.has(sessionID)) emitStep(sessionID, "Verified the remaining requirement in the same Integrator run.", "stop")
      }
      if (existsSync(marker)) finish()
      else {
        const watcher = watch(path.dirname(marker), { persistent: false }, () => {
          if (!existsSync(marker)) return
          watcher.close()
          finish()
        })
        if (existsSync(marker)) { watcher.close(); finish() }
      }
    }
    return { data: { id: data!.id, sessionID } }
  },
}

try {
  const result = await coordinate({
    directory, stage: "integrator", snapshot, feedback, instructions, handoff, policy, agents, transport,
    builderSessionID: previousSession,
    claimDirectory: path.join(path.dirname(resultFile), "fixture-claims"),
    saveSession: id => saveBuilderSession(sessionFile, id),
    saveRollover: edge => saveSessionRollover(sessionFile, edge),
    output(role, session, value) {
      const label = role === "builder" ? "Integrator" : role === "supervisor" ? "Supervisor advisory" : role
      process.stdout.write(role === "builder" || role === "tasks"
        ? `\n[${label} ${session}]\n${value}\n`
        : `\n[${label} ${session}] ${JSON.stringify(value)}\n`)
    },
  })
  await saveBuildResult(resultFile, { version: 1, stage: "integrator", report: result.report })
} catch (error) {
  console.error("[spec-supervisor]", (error as Error).message)
  process.exitCode = 1
}
