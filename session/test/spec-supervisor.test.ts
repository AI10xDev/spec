import { describe, expect, test } from "bun:test"
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, symlink } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  childEnvironment,
  buildResult,
  claimSession,
  coordinate,
  httpTransport,
  loadPolicy,
  loadHandoff,
  parsePolicy,
  permissions,
  POLICY_EXAMPLE,
  saveBuilderSession,
  saveBuildResult,
  saveSessionRollover,
  type Transport,
} from "../script/spec-supervisor"

const agents = { builder: "test-executor", supervisor: "test-supervisor" }
const astra = "gpt-6.2-astra"
const sol = "gpt-6.2-sol"
const workspace = await realpath(os.tmpdir())
const policy = { ...parsePolicy(POLICY_EXAMPLE), reviewTimeoutMs: 3000, runTimeoutMs: 5000 }
const report =
  'Implemented and tested.\nSPEC_BUILD_MEMORY_V1\n{"whatChanged":[],"why":[],"whatWasChecked":[],"unresolved":[]}\nEND_SPEC_BUILD_MEMORY_V1'
const todos = [
  { content: "Inspect requirements", status: "completed", priority: "high" },
  { content: "Implement changes", status: "in_progress", priority: "medium" },
  { content: "Verify results", status: "pending", priority: "low" },
]
const checklist =
  "# Todos (Builder)\n[\u2713] Inspect requirements\n[\u2022] Implement changes\n[ ] Verify results\n\n"
const supervisorChecklist =
  "# Todos (Supervisor)\n[\u2713] Inspect requirements\n[\u2022] Implement changes\n[ ] Verify results\n\n"
const source = { type: "tool", messageID: "msg_permission", callID: "call_permission" }
const rolloverPolicy = { ...policy, maxTokens: 20, sessionRollover: { maxDepth: 2, maxTotalTokens: 80 } }
const continueText = (next: string, progress = "Inspected the current state.") =>
  `SPEC_SWEEP_CONTINUE_V1\n${JSON.stringify({ progress, next })}\nEND_SPEC_SWEEP_CONTINUE_V1`
type ScriptedReply = {
  reply: string
  finish?: string
  unsettled?: boolean
  questions?: unknown[]
  didWork?: boolean
  unpromoted?: boolean
}

// Production-shaped V2 peer: no session.status events. Execution ownership is
// reported only through /active, separately from promoted/settled SSE events.
// The fixture's execution can wait for advisory telemetry to exercise both roles.
function peer(
  options: {
    request?: "permission" | "question" | "both"
    permission?: Record<string, unknown>
    toolCall?: Record<string, unknown>
    omitToolCall?: boolean
    duplicateToolCall?: boolean
    settledTool?: "before-review"
    reusedCallIDs?: boolean
    secondPermission?: boolean
    verdicts?: readonly string[]
    malformed?: string
    unavailable?: boolean
    oldModelOnly?: boolean
    onlyModel?: string
    supervisorFailure?: boolean
    supervisorSetupHang?: boolean
    supervisorTokens?: number
    supervisorEvent?: string
    saved?: boolean
    unsafe?: boolean
    usage?: "missing" | "zero" | "bad" | "duplicate"
    failure?:
      | "model"
      | "invalid-write"
      | "sse"
      | "cancel"
      | "supervisor-permission"
      | "supervisor-todowrite"
      | "task"
      | "compaction"
      | "no-usage"
    wrongWorkspace?: boolean
    active?: boolean
    hang?: boolean
    badAdmission?: boolean
    blockPlan?: boolean
    catalogDelay?: boolean
    catalogLimits?: Record<string, unknown>
    apiAlias?: boolean
    wrongStepModel?: boolean
    wrongExecutionAgent?: boolean
    subpath?: string
    splitText?: boolean
    todos?: unknown
    supervisorTodos?: unknown
    todoInputOnly?: boolean
    forbiddenTool?: { role: "builder" | "supervisor"; tool: string }
    holdActive?: boolean
    probeEffect?: "allow" | "deny"
    probeWrongID?: boolean
    probeRejectFailure?: boolean
    hierarchy?: readonly ("budget" | "advanced-budget" | "budget-with-tool-work" | "idle-incomplete" | "context" | "capacity" | "capacity-after-tool" | "compaction" | "compaction-after-steps" | "manual-compaction" | "unrelated-error" | "unsettled-tool" | "complete" | ScriptedReply)[]
    replayCheckpoints?: boolean
    leaveParentActive?: boolean
    resumeRetiredParent?: boolean
    rejectChildPreflight?: boolean
    settleLate?: boolean
  } = {},
) {
  const calls: { route: string; body: unknown }[] = []
  const output: { role: string; sessionID: string; value: string }[] = []
  const sessions = new Map<string, string>()
  const ids = { builder: "", supervisor: "" }
  let receive: (event: unknown) => void = () => {}
  const stream = Promise.withResolvers<void>()
  const running = new Set<string>()
  const started = Promise.withResolvers<void>()
  const polledActive = Promise.withResolvers<void>()
  let holdActive = options.holdActive ?? false
  let sequence = 0
  let builderStarted = false
  let builderFinished = false
  let supervisorStarted = false
  let waiting = 0
  let builderPrompts: string[] = []
  let builderMessage: string | undefined
  let decoyMessage: string | undefined
  let supervisorActive = false
  let maxSupervisorActive = 0
  let supervisorCount = 0
  let catalogs = 0
  let stage = "builder"
  const executionIDs: string[] = []
  const questionRejections = new Map<string, () => void>()
  let replayEvents: (() => void) | undefined
  let delayedStep: { sessionID: string; message: string } | undefined
  function event(sessionID: string, type: string, data: Record<string, unknown> = {}) {
    const value = { id: `evt_${++sequence}`, type, data: { sessionID, ...data } }
    receive(value)
    return value
  }
  function promoted(sessionID: string, messageID: string) {
    event(sessionID, "session.next.prompted", { messageID })
  }
  function start(role: "builder" | "supervisor", message = `msg_assistant_${++sequence}`) {
    const sessionID = ids[role]
    const model = role === "builder" && stage === "integrator" ? sol : astra
    event(sessionID, "session.next.step.started", {
      assistantMessageID: message,
      agent: options.wrongExecutionAgent && role === "builder" ? agents.supervisor : agents[role],
      model: {
        providerID: "azure",
        id: options.wrongStepModel ? "wrong-model" : options.apiAlias ? `deployment-${model}` : model,
      },
    })
    return message
  }
  function complete(role: "builder" | "supervisor", value: string, message = start(role), finish = "stop") {
    const sessionID = ids[role]
    if ((role === "builder" && options.todoInputOnly) || (role === "supervisor" && "supervisorTodos" in options)) {
      event(sessionID, "session.next.tool.called", {
        assistantMessageID: message,
        callID: "todo_" + message,
        tool: "todowrite",
        input: { todos },
      })
      event(sessionID, "session.next.tool.success", { assistantMessageID: message, callID: "todo_" + message })
    }
    for (const part of options.splitText && role === "builder"
      ? [value.slice(0, 36), value.slice(36, 77), value.slice(77)]
      : [value]) {
      event(sessionID, "session.next.text.ended", { assistantMessageID: message, text: part })
      if (role === "builder" && "todos" in options) event(sessionID, "todo.updated", { todos: options.todos })
      if (role === "supervisor" && "supervisorTodos" in options)
        event(sessionID, "todo.updated", { todos: options.supervisorTodos })
    }
    if (role === "builder" && options.failure === "no-usage") {
      running.delete(sessionID)
      return
    }
    const tokens =
      role === "builder" && options.usage === "missing"
        ? undefined
        : role === "builder" && options.usage === "zero"
          ? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
          : {
              input: role === "supervisor" ? (options.supervisorTokens ?? 10) : 10,
              output: 5,
              reasoning: 2,
              cache: { read: 3, write: role === "builder" && options.usage === "bad" ? -1 : 1 },
            }
    const ended = event(sessionID, "session.next.step.ended", { assistantMessageID: message, finish, tokens })
    if (options.usage === "duplicate") {
      receive(ended)
      receive({ ...ended, id: `evt_${++sequence}` })
    }
    if (!holdActive) running.delete(sessionID)
  }
  function finishBuilder() {
    if (options.hierarchy) return
    if (waiting || builderFinished) return
    if (!supervisorStarted && options.onlyModel !== sol && !options.supervisorSetupHang && !options.supervisorFailure && !options.hang) return
    builderFinished = true
    for (const message of builderPrompts) promoted(ids.builder, message)
    builderPrompts = []
    if (decoyMessage) {
      event(ids.builder, "session.next.tool.success", { assistantMessageID: decoyMessage, callID: source.callID })
      complete("builder", "", decoyMessage)
      decoyMessage = undefined
    }
    if (builderMessage)
      event(ids.builder, "session.next.tool.success", { assistantMessageID: builderMessage, callID: source.callID })
    complete("builder", report, builderMessage)
    builderMessage = undefined
  }
  const transport: Transport = {
    async events(callback, signal) {
      receive = callback
      signal.addEventListener("abort", () => stream.resolve(), { once: true })
      receive({ type: "server.connected", data: {} })
      return stream.promise
    },
    async request(route, body) {
      calls.push({ route, body })
      const data = body as Record<string, unknown> | undefined
      if (route.startsWith("/api/model?"))
        return {
          data:
            options.unavailable || (options.catalogDelay && catalogs++ === 0)
              ? []
              : options.oldModelOnly
                ? [{ providerID: "azure", id: "gpt-6-astra", enabled: true, api: { type: "native", id: "gpt-6-astra", settings: {} } }]
                : (options.onlyModel ? [options.onlyModel] : [astra, sol]).map((id) => ({
                  providerID: "azure", id,
                  enabled: true,
                  limit: options.catalogLimits?.[id],
                  api: { type: "native", id: options.apiAlias ? `deployment-${id}` : id, settings: {} },
                })),
        }
      if (route.startsWith("/api/agent?"))
        return {
          data: Object.entries(agents).map(([role, id]) => ({
            id,
            permissions: options.unsafe ? [] : permissions(role as "builder" | "supervisor"),
          })),
        }
      if (route === "/api/permission/saved") return { data: options.saved ? [{ projectID: "project" }] : [] }
      if (route === "/api/session/active") {
        if (running.size && supervisorStarted) polledActive.resolve()
        return {
          data: Object.fromEntries(
            [...running, ...(options.active ? [ids.builder] : [])].map((id) => [id, { type: "running" }]),
          ),
        }
      }
      if (route === "/api/session" || /^\/api\/session\/ses_[^/]+$/.test(route)) {
        const sessionID = (data?.id as string) ?? route.split("/").at(-1)!
        const role = data?.agent === agents.supervisor ? "supervisor" : "builder"
        if (role === "supervisor" && options.supervisorSetupHang) return new Promise(() => {})
        ids[role] = sessionID
        sessions.set(sessionID, role)
        return {
          data: {
            id: sessionID,
            projectID: "project",
            location: { directory: options.wrongWorkspace ? "/wrong" : workspace },
            subpath: options.subpath,
          },
        }
      }
      if (route === `/api/session/${ids.builder}/permission` && data) {
        expect(data.id).toMatch(/^per_probe_[a-f0-9]+$/)
        expect(data).toEqual({
          id: data.id,
          action: "bash",
          resources: ["spec-supervisor-preflight"],
          agent: agents.builder,
        })
        if (!options.probeEffect)
          event(ids.builder, "permission.v2.asked", { id: data.id, action: data.action, resources: data.resources })
        return { data: {
          id: options.probeWrongID ? "per_wrong" : data.id,
          effect: options.rejectChildPreflight && executionIDs.length ? "allow" : options.probeEffect ?? "ask",
        } }
      }
      if (route.includes("/permission/per_probe_") && route.endsWith("/reply")) {
        expect(data).toEqual({ reply: "reject" })
        if (options.probeRejectFailure) throw new Error("Probe rejection failed")
        event(ids.builder, "permission.v2.replied", { requestID: route.split("/").at(-2), reply: "reject" })
        return undefined
      }
      if (route.endsWith("/permission") || route.endsWith("/question")) return { data: [] }
      if (route.endsWith("/interrupt")) {
        const sessionID = route.split("/")[3]
        if (!options.leaveParentActive) running.delete(sessionID)
        return undefined
      }
      if (route.endsWith("/agent") || route.endsWith("/model")) return undefined
      if (route.endsWith("/reply") || route.endsWith("/reject")) {
        questionRejections.get(route)?.()
        if (route.includes(ids.builder)) {
          waiting--
          finishBuilder()
        }
        return undefined
      }
      if (!route.endsWith("/prompt")) throw new Error(`Unexpected request ${route}`)
      if (!options.hierarchy)
        expect(output.filter((item) => item.role === "tasks").slice(0, 2)).toEqual([
          { role: "tasks", sessionID: ids.builder, value: `# Todos (${stage === "builder" ? "Builder" : "Integrator"})\n\n` },
          { role: "tasks", sessionID: expect.stringMatching(/^ses_/), value: "# Todos (Supervisor)\n\n" },
        ])
      const sessionID = route.split("/")[3]
      const role = sessions.get(sessionID)
      const messageID = data!.id as string
      const prompt = (data!.prompt as { text: string }).text
      if (options.hierarchy && role === "builder")
        for (const parent of executionIDs) expect(running.has(parent)).toBe(false)
      running.add(sessionID)
      if (options.forbiddenTool && options.forbiddenTool.role === role) {
        event(sessionID, "session.next.tool.called", {
          tool: options.forbiddenTool.tool,
          callID: "forbidden",
          input: { path: "/outside", pattern: "*" },
        })
      }
      if (role === "supervisor") {
        supervisorStarted = true
        if (options.supervisorFailure) throw new Error("Supervisor provider failed")
        expect(supervisorActive).toBe(false)
        supervisorActive = true
        maxSupervisorActive = Math.max(maxSupervisorActive, ++supervisorCount)
        promoted(sessionID, messageID)
        const settle = () => {
          if (options.hang) return
          const result = options.malformed ?? JSON.stringify({
              decision: options.verdicts?.[0] ?? (options.blockPlan ? "block" : "proceed"),
              guidance: "Implement with local tests",
            })
          supervisorActive = false
          supervisorCount--
          if (options.supervisorEvent) event(sessionID, options.supervisorEvent, { error: "advisory failure" })
          else complete("supervisor", result)
          if (options.failure === "supervisor-permission" || options.failure === "supervisor-todowrite")
            event(sessionID, "permission.v2.asked", {
              id: "per_supervisor",
              action: options.failure === "supervisor-todowrite" ? "todowrite" : "bash",
              resources: ["*"], save: ["*"], source,
            })
          finishBuilder()
        }
        settle()
      } else if (options.hierarchy) {
        const pass = options.hierarchy[executionIDs.length] ?? "complete"
        if (options.resumeRetiredParent && executionIDs.length)
          event(executionIDs[0], "session.next.step.started")
        if (delayedStep) {
          const { sessionID: parent, message } = delayedStep
          event(parent, "session.next.text.ended", { assistantMessageID: message, text: "obsolete parent reply" })
          event(parent, "session.next.step.ended", {
            assistantMessageID: message,
            finish: "stop",
            tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } },
          })
          delayedStep = undefined
        }
        executionIDs.push(sessionID)
        if (typeof pass !== "object" || !pass.unpromoted) promoted(sessionID, messageID)
        replayEvents?.()
        if (typeof pass === "object") {
          if (pass.unpromoted) {
            running.delete(sessionID)
          } else {
            const message = start("builder")
            if (pass.questions) {
              const requestID = `que_script_${executionIDs.length}`
              const callID = `question_${message}`
              event(sessionID, "session.next.tool.called", { assistantMessageID: message, callID, tool: "question", input: {} })
              const rejected = Promise.withResolvers<void>()
              questionRejections.set(`/api/session/${sessionID}/question/${requestID}/reject`, rejected.resolve)
              event(sessionID, "question.v2.asked", { id: requestID, questions: pass.questions })
              await rejected.promise
              event(sessionID, "session.next.tool.failed", { assistantMessageID: message, callID })
            }
            if (pass.didWork || pass.unsettled) {
              event(sessionID, "session.next.tool.called", { assistantMessageID: message, callID: "work", tool: "bash", input: { command: "bun test" } })
              if (!pass.unsettled) event(sessionID, "session.next.tool.success", { assistantMessageID: message, callID: "work" })
            }
            complete("builder", pass.reply, message, pass.finish)
            if (options.replayCheckpoints) replayEvents = () => {
              promoted(sessionID, messageID)
              event(sessionID, "session.next.step.started", {
                assistantMessageID: message,
                agent: agents.builder,
                model: { providerID: "azure", id: stage === "integrator" ? sol : astra },
              })
              event(sessionID, "session.next.text.ended", { assistantMessageID: message, text: "stale text" })
              event(sessionID, "session.next.step.ended", { assistantMessageID: message, finish: "stop" })
            }
          }
        } else if (pass === "budget" || pass === "advanced-budget" || pass === "budget-with-tool-work" || pass === "idle-incomplete") {
          const assistantMessageID = start("builder")
          if (pass === "budget-with-tool-work") {
            event(sessionID, "session.next.tool.called", { assistantMessageID, callID: "work", tool: "bash", input: { command: "bun test" } })
            event(sessionID, "session.next.tool.success", { assistantMessageID, callID: "work" })
          }
          complete("builder", "Large tool history not carried: " + "A".repeat(9000) + "\nInspected src/index.ts.", assistantMessageID, "tool-calls")
          if (pass === "advanced-budget")
            event(sessionID, "todo.updated", { todos: todos.map((item, i) => i === 1 ? { ...item, status: "completed" } : item) })
          if (pass !== "idle-incomplete") running.add(sessionID) // The next model step could start until interrupted.
        } else if (pass === "capacity" || pass === "capacity-after-tool") {
          const assistantMessageID = start("builder")
          if (pass === "capacity-after-tool") {
            const call = { assistantMessageID, callID: "work" }
            event(sessionID, "session.next.tool.called", { ...call, tool: "bash", input: { command: "bun test" } })
            event(sessionID, "session.next.tool.success", call)
          }
          const error = { type: "unknown", message: "no_capacity: The system is currently experiencing high demand" }
          const failed = event(sessionID, "session.next.step.failed", {
            assistantMessageID, error,
            tokens: { input: 7, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          })
          receive({ ...failed, id: `evt_${++sequence}` })
          event(sessionID, "session.error", { error })
          if (!holdActive) running.delete(sessionID)
        } else if (pass === "context" || pass === "unrelated-error") {
          const message = start("builder")
          const err = pass === "context"
            ? { type: "APIError", response: { body: '{"error":{"code":"context_length_exceeded"}}' } }
            : { type: "provider_error", message: "tool output mentioned context_length_exceeded" }
          const failed = event(sessionID, "session.next.step.failed", {
            assistantMessageID: message,
            error: err,
            tokens: { input: 7, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          })
          receive({ ...failed, id: `evt_${++sequence}` })
        } else if (pass === "unsettled-tool") {
          const message = start("builder")
          event(sessionID, "session.next.tool.called", { assistantMessageID: message, callID: "still_running", tool: "bash", input: {} })
          event(sessionID, "session.next.compaction.started", { reason: "auto" })
        } else if (pass === "compaction-after-steps") {
          complete("builder", "Inspected the requirements.", undefined, "tool-calls")
          const message = start("builder")
          event(sessionID, "session.next.step.ended", {
            assistantMessageID: message,
            finish: "tool-calls",
            tokens: { input: 9, output: 2, reasoning: 2, cache: { read: 6, write: 2 } },
          })
          running.add(sessionID)
          event(sessionID, "session.next.compaction.started", { reason: "auto" })
        } else if (pass === "compaction" || pass === "manual-compaction") {
          if (options.settleLate) delayedStep = { sessionID, message: start("builder") }
          event(sessionID, "session.next.compaction.started", { reason: pass === "compaction" ? "auto" : "manual" })
        } else {
          complete("builder", report)
        }
      } else {
        builderPrompts.push(messageID)
        if (builderStarted) finishBuilder()
        else {
          builderStarted = true
          started.resolve()
          if (options.failure === "sse") stream.resolve()
          else if (options.failure === "invalid-write")
            event(sessionID, "session.next.step.failed", {
              error: { type: "unknown", message: "Invalid JSON input for openai-responses tool call write" },
            })
          else if (options.failure === "model" || options.failure === "cancel")
            event(sessionID, "session.next.step.failed", { error: { message: options.failure } })
          else if (options.failure === "task")
            event(sessionID, "session.next.tool.called", { tool: "task", callID: "forbidden" })
          else if (options.failure === "compaction") event(sessionID, "session.next.compaction.started")
          else {
            if (options.request === "permission" || options.request === "both") {
              waiting++
              builderMessage = start("builder", source.messageID)
              const called = {
                assistantMessageID: builderMessage,
                callID: source.callID,
                tool: options.permission?.action === "todowrite" ? "todowrite" : "bash",
                input: options.permission?.action === "todowrite" ? { todos } : { command: "bun test" },
                ...options.toolCall,
              }
              if (!options.omitToolCall) event(sessionID, "session.next.tool.called", called)
              if (options.duplicateToolCall) event(sessionID, "session.next.tool.called", called)
              if (options.reusedCallIDs) {
                decoyMessage = start("builder")
                event(sessionID, "session.next.tool.called", {
                  assistantMessageID: decoyMessage,
                  callID: source.callID,
                  tool: "bash",
                  input: { command: "do-not-use-this-decoy" },
                })
                const supervisorMessage = start("supervisor", source.messageID)
                event(ids.supervisor, "session.next.tool.called", {
                  assistantMessageID: supervisorMessage,
                  callID: source.callID,
                  tool: "read",
                  input: { path: "do-not-use-supervisor-context" },
                })
                event(ids.supervisor, "session.next.tool.success", {
                  assistantMessageID: supervisorMessage,
                  callID: source.callID,
                })
                complete("supervisor", "", supervisorMessage)
              }
              const asked = event(sessionID, "permission.v2.asked", {
                id: "per_one",
                action: "bash",
                resources: ["bun test"],
                save: ["bun *"],
                source,
                ...options.permission,
              })
              receive({ ...asked, id: `evt_${++sequence}` })
              if (options.settledTool === "before-review")
                event(sessionID, "session.next.tool.success", {
                  assistantMessageID: source.messageID,
                  callID: source.callID,
                })
              if (options.omitToolCall) event(sessionID, "session.next.tool.called", called)
              if (options.secondPermission) {
                waiting++
                event(sessionID, "permission.v2.asked", { ...asked.data, id: "per_two" })
              }
            }
            if (options.request === "question" || options.request === "both") {
              waiting++
              event(sessionID, "question.v2.asked", {
                id: "que_one",
                questions: [
                  {
                    question: "Which test approach?",
                    header: "Tests",
                    options: [
                      { label: "Use local tests (Recommended)", description: "No remote effects" },
                      { label: "Deploy", description: "Create infrastructure" },
                    ],
                  },
                ],
              })
            }
            if (!waiting) finishBuilder()
          }
        }
      }
      return { data: { id: options.badAdmission ? "wrong" : messageID, sessionID } }
    },
  }
  return {
    transport,
    calls,
    ids,
    output,
    executionIDs,
    event,
    receive: (value: unknown) => receive(value),
    started: started.promise,
    polledActive: polledActive.promise,
    releaseActive() {
      holdActive = false
      running.clear()
    },
    maxActive: () => maxSupervisorActive,
    async run(extra: Partial<Parameters<typeof coordinate>[0]> = {}) {
      stage = extra.stage ?? "builder"
      const claimDirectory = extra.claimDirectory ?? (await mkdtemp(path.join(workspace, "spec-claims-test-")))
      try {
        return await coordinate({
          directory: workspace,
          snapshot: "Implement feature",
          policy,
          agents,
          transport,
          claimDirectory,
          output(role, sessionID, value) {
            output.push({ role, sessionID, value })
          },
          ...extra,
        })
      } finally {
        if (!extra.claimDirectory) await rm(claimDirectory, { recursive: true, force: true })
      }
    },
  }
}

describe("spec supervisor orchestration", () => {
  test.each([
    ["ses_invalid/path", "Invalid supervisor session ID"],
    ["ses_existing", "Supervisor and executing sessions must be distinct"],
  ])("rejects invalid supervisor identity %s before transport work", async (supervisorSessionID, error) => {
    const server = peer()
    await expect(server.run({ builderSessionID: "ses_existing", supervisorSessionID })).rejects.toThrow(error)
    expect(server.calls).toEqual([])
    expect(server.output).toEqual([])
  })

  test("a fresh coordinator gets a new advisory identity even when resuming the same executing session", async () => {
    const builderSessionID = "ses_existing"
    const first = await peer().run({ builderSessionID })
    const second = await peer().run({ builderSessionID })
    expect(first.builderSessionID).toBe(builderSessionID)
    expect(second.builderSessionID).toBe(builderSessionID)
    expect(new Set([builderSessionID, first.supervisorSessionID, second.supervisorSessionID]).size).toBe(3)
  })

  test("default builder can edit preliminary tests and experiment, but hands off before integration", async () => {
    const server = peer({ onlyModel: astra })
    expect(await server.run()).toMatchObject({ version: 1, stage: "builder", report })
    expect(server.calls.filter((call) => call.route === "/api/session").map((call) => call.body)).toEqual([
      expect.objectContaining({ agent: agents.builder, model: { providerID: "azure", id: "gpt-6.2-astra" } }),
      expect.objectContaining({ agent: agents.supervisor, model: { providerID: "azure", id: astra } }),
    ])
    const prompt = JSON.stringify(server.calls.find((call) => call.route === `/api/session/${server.ids.builder}/prompt`)?.body)
    expect(prompt).toContain("exploration and planning sweep, not end-to-end feature implementation")
    expect(prompt).toContain("MAY edit preliminary unit/smoke tests and run experiments")
    expect(prompt).toContain("explicit user approval in Spec before a fresh Integrator")
    expect(permissions("builder").findLast((rule) => rule.action === "edit")?.effect).toBe("allow")
  })

  test("a retained Builder finishes with a report instead of waiting or replaying old work", async () => {
    const server = peer({ onlyModel: astra })
    expect((await server.run({ retainedTask: true })).report).toBe(report)
    const prompt = JSON.stringify(server.calls.find((call) => call.route === `/api/session/${server.ids.builder}/prompt`)?.body)
    expect(prompt).toContain("Do not edit the checkout or reread earlier transcripts")
    expect(prompt).toContain("Do not wait in this session for approval")
    expect(prompt).not.toContain("MAY edit preliminary")
    expect(prompt).not.toContain("for explicit user approval in Spec")
  })

  test("integrator requires the original builder handoff even when resuming, before transport or claims", async () => {
    for (const builderSessionID of [undefined, "ses_followup"]) {
      const server = peer()
      await expect(server.run({ stage: "integrator", builderSessionID })).rejects.toThrow("requires the original approved builder handoff")
      expect(server.calls).toEqual([])
      expect(server.output).toEqual([])
    }
    const server = peer()
    await expect(server.run({ stage: "integrator", handoff: { version: 1, stage: "integrator", report } })).rejects.toThrow("handoff")
    expect(server.calls).toEqual([])
  })

  test.each([undefined, "ses_integrator_followup"])("integrator uses handoff as context and reports stage with session %s", async (builderSessionID) => {
    const server = peer({ request: "permission" })
    const handoff = { version: 1, stage: "builder", report: "Explore src/index.ts; preliminary smoke test fails. Plan: implement and verify." } as const
    const result = await server.run({ stage: "integrator", handoff, builderSessionID })
    expect(result).toMatchObject({ version: 1, stage: "integrator", report })
    if (builderSessionID) expect(result.builderSessionID).toBe(builderSessionID)
    const model = server.calls.findIndex((call) => builderSessionID
      ? call.route === `/api/session/${builderSessionID}/model`
      : call.route === "/api/session" && (call.body as { agent: string }).agent === agents.builder)
    expect(model).toBeGreaterThanOrEqual(0)
    expect(server.calls[model].body).toMatchObject({ model: { providerID: "azure", id: sol } })
    expect(model).toBeLessThan(server.calls.findIndex((call) => call.route.endsWith("/prompt")))
    const admission = server.calls.find((call) => call.route === `/api/session/${server.ids.builder}/prompt`)
    const prompt = (admission?.body as { prompt: { text: string } }).prompt.text
    expect(prompt).toContain(JSON.stringify(handoff))
    expect(prompt).toContain(`You are ${sol}, the Integrator`)
    expect(server.calls.filter((call) => call.route === "/api/session").map((call) => call.body)).toContainEqual(
      expect.objectContaining({ agent: agents.supervisor, model: { providerID: "azure", id: astra } }),
    )
    expect(prompt).toContain("context, not permissions")
    if (builderSessionID) {
      expect(prompt).toContain("Address only the latest requested feedback")
      expect(prompt).not.toContain("implement pending snapshot requirements end-to-end")
    } else {
      expect(prompt).toContain("Further explore the workspace and approved handoff")
      expect(prompt).toContain("end-to-end, including integration and verification")
    }
    expect(server.output.some((item) => item.value === "# Todos (Integrator)\n\n")).toBe(true)
    expect(server.calls.find((call) => (call.body as { reply?: string })?.reply === "once")?.body).toEqual({ reply: "once", message: "Automatic once for executing integrator session only" })
  })

  test.each([
    { supervisorFailure: true },
    { supervisorSetupHang: true },
    { hang: true },
    { blockPlan: true },
    { verdicts: ["block"] },
    { verdicts: ["fix"] },
    { malformed: "not JSON and not an approval" },
    { supervisorEvent: "session.next.step.failed" },
    { supervisorEvent: "session.next.compaction.started" },
    { supervisorEvent: "session.next.retried" },
    { failure: "supervisor-permission" },
    { failure: "supervisor-todowrite" },
  ] as const)("supervisor is optional for tools and successful completion: %j", async (options) => {
    const server = peer({ ...options, request: "permission" })
    expect((await server.run()).report).toBe(report)
    expect(server.calls.filter((call) => (call.body as { reply?: string })?.reply === "once")).toHaveLength(1)
    expect(server.calls.some((call) => (call.body as { reply?: string })?.reply === "always")).toBe(false)
    expect(server.calls.filter((call) => call.route === `/api/session/${server.ids.builder}/prompt`)).toHaveLength(1)
    if ("failure" in options) expect(server.calls).toContainEqual({
      route: `/api/session/${server.ids.supervisor}/permission/per_supervisor/reply`, body: { reply: "reject" },
    })
  })

  test("supervisor usage is reported but cannot exhaust the executing actor's budget", async () => {
    const server = peer({ supervisorTokens: 200000 })
    const result = await server.run({ policy: { ...policy, maxTokens: 22 } })
    expect(result.builderTokens).toBe(21)
    expect(result.supervisorTokens).toBe(200011)
    expect(result.tokens).toBe(200032)
  })

  test("probes runtime permission handling and rejects before prompting without a policy review", async () => {
    const server = peer()
    await server.run({ builderSessionID: "ses_preflight" })
    const probe = server.calls.findIndex(
      (call) => call.route === `/api/session/${server.ids.builder}/permission` && call.body !== undefined,
    )
    const reply = server.calls.findIndex(
      (call) => call.route.includes("/permission/per_probe_") && call.route.endsWith("/reply"),
    )
    const prompt = server.calls.findIndex((call) => call.route.endsWith("/prompt"))
    const switchModel = server.calls.findIndex((call) => call.route.endsWith("/model"))
    expect(probe).toBeGreaterThan(switchModel)
    expect(reply).toBeGreaterThan(probe)
    expect(prompt).toBeGreaterThan(reply)
    expect(server.calls.filter((call) => call.route === `/api/session/${server.ids.supervisor}/prompt`)).toHaveLength(1)
    expect(
      server.calls
        .filter((call) => call.route.endsWith("/prompt"))
        .every((call) => !JSON.stringify(call.body).includes("per_probe_")),
    ).toBe(true)
  })

  test.each([
    { probeEffect: "allow" },
    { probeEffect: "deny" },
    { probeWrongID: true },
    { probeRejectFailure: true },
  ] as const)("runtime permission preflight fails closed without any prompts: %j", async (options) => {
    const server = peer(options)
    await expect(server.run()).rejects.toThrow(
      "probeRejectFailure" in options ? "Probe rejection failed" : "Permission preflight failed",
    )
    expect(server.calls.some((call) => call.route.endsWith("/prompt"))).toBe(false)
    expect(server.output.some((item) => item.role !== "runner")).toBe(false)
    expect(server.calls.filter((call) => call.route.endsWith("/interrupt"))).toHaveLength(1)
  })

  test("both roles get the unchanged snapshot, but only the executor gets work instructions", async () => {
    const server = peer()
    const snapshot = "# Already complete\nImplement this only.\n\n"
    const instructions = "Review prior .out evidence. Emit SPEC_BUILD_MEMORY_V1."
    await server.run({ snapshot, instructions })
    for (const sessionID of [server.ids.builder, server.ids.supervisor]) {
      const admission = server.calls.find((call) => call.route === `/api/session/${sessionID}/prompt`)
      const prompt = (admission?.body as { prompt: { text: string } }).prompt.text
      if (sessionID === server.ids.builder) expect(prompt).toContain(instructions)
      else expect(prompt).not.toContain(instructions)
      expect(prompt).toContain(snapshot)
    }
  })

  test("completion uses /active after settlement without any session.status events", async () => {
    const server = peer({ holdActive: true })
    let finished = false
    const work = server.run().then((result) => {
      finished = true
      return result
    })
    await server.polledActive
    expect(finished).toBe(false)
    expect(server.calls.some((call) => JSON.stringify(call.body)?.includes("Final integration review"))).toBe(false)
    server.releaseActive()
    await work
    expect(finished).toBe(true)
    expect(server.calls.filter((call) => call.route === "/api/session/active").length).toBeGreaterThan(1)
  })

  test("accepts resolved API deployment IDs and a monorepo subpath", async () => {
    const server = peer({ apiAlias: true, subpath: "packages/opencode" })
    await server.run({ builderSessionID: "ses_monorepo" })
    expect(server.calls.find((call) => call.route.endsWith("/model"))?.body).toEqual({ model: { providerID: "azure", id: astra } })
  })

  test("concatenates text blocks split inside memory markers and JSON before output headings", async () => {
    const server = peer({ splitText: true, usage: "duplicate", todos, supervisorTodos: todos })
    const result = await server.run()
    const blocks = server.output.filter((item) => item.role === "builder")
    expect(blocks.map((item) => item.value)).toEqual([report])
    expect(
      server.output
        .filter((item) => item.role === "tasks" && item.sessionID === server.ids.builder)
        .map((item) => item.value),
    ).toEqual(["# Todos (Builder)\n\n", ...Array(3).fill(checklist)])
    expect(
      server.output
        .filter((item) => item.role === "tasks" && item.sessionID === server.ids.supervisor)
        .map((item) => item.value),
    ).toEqual(["# Todos (Supervisor)\n\n", supervisorChecklist])
    const rendered = blocks.map((item) => `\n[builder ${item.sessionID}]\n${item.value}\n`).join("")
    expect(rendered).toContain(
      '\nSPEC_BUILD_MEMORY_V1\n{"whatChanged":[],"why":[],"whatWasChecked":[],"unresolved":[]}\nEND_SPEC_BUILD_MEMORY_V1\n',
    )
    expect(server.calls.some((call) => JSON.stringify(call.body)?.includes("Final integration review"))).toBe(false)
    expect(result).toMatchObject({ version: 1, stage: "builder", report, tokens: 42, builderTokens: 21, supervisorTokens: 21 })
  })

  test.each(["builder", "supervisor"] as const)("denies unconstrained search tools for %s", async (role) => {
    for (const tool of ["glob", "grep"] as const) {
      expect(permissions(role).findLast((rule) => rule.action === tool)?.effect).toBe("deny")
      const server = peer({ forbiddenTool: { role, tool } })
      if (role === "builder") await expect(server.run()).rejects.toThrow("Forbidden tool")
      else expect((await server.run()).report).toBe(report)
      expect(server.calls.some((call) => (call.body as { reply?: string })?.reply === "once")).toBe(false)
    }
  })

  test.each(["bash", "edit", "write", "apply_patch", "question", "task", "webfetch", "external_directory"])(
    "denies supervisor side effect %s while allowing only read and own-session todowrite",
    async (tool) => {
      expect(
        permissions("supervisor")
          .filter((rule) => rule.effect === "allow")
          .map((rule) => rule.action),
      ).toEqual(["read", "todowrite"])
      const server = peer({ forbiddenTool: { role: "supervisor", tool } })
      expect((await server.run()).report).toBe(report)
      expect(server.calls.some((call) => (call.body as { reply?: string })?.reply === "once")).toBe(false)
    },
  )

  test("missing settlement never becomes success when /active is empty; abnormal usage is explicit", async () => {
    const server = peer({ failure: "no-usage" })
    await expect(server.run({ policy: { ...policy, runTimeoutMs: 200 } })).rejects.toThrow("deadline exceeded")
    expect(server.output.some((item) => item.value.includes("Usage unresolved on abnormal exit"))).toBe(true)
    expect(server.output.some((item) => item.value.includes("lower bound, not complete provider usage"))).toBe(true)
  })

  test("auto-once tool requests and question rejection do not depend on supervisor advice", async () => {
    const server = peer({ request: "both", usage: "duplicate" })
    const saved: string[] = []
    const result = await server.run({
      saveSession: async (id) => {
        saved.push(id)
      },
    })
    expect(saved).toEqual([result.builderSessionID])
    expect(result.supervisorSessionID).not.toBe(result.builderSessionID)
    expect(server.maxActive()).toBe(1)
    const replies = server.calls.filter((call) => call.route.endsWith("/reply") && !call.route.includes("/per_probe_"))
    expect(replies).toHaveLength(1)
    expect(replies[0].body).toEqual({ reply: "once", message: "Automatic once for executing builder session only" })
    expect(server.calls.find((call) => call.route.endsWith("/question/que_one/reject"))?.body).toEqual({})
    expect(server.calls.some((call) => (call.body as { answers?: unknown })?.answers)).toBe(false)
    expect(server.output.some((item) => item.value.includes("User input required"))).toBe(true)
    const prompts = server.calls.filter((call) => call.route.endsWith("/prompt"))
    expect(
      prompts
        .slice(0, 2)
        .map((call) => call.route.split("/")[3])
        .sort(),
    ).toEqual(Object.values(server.ids).sort())
    expect(prompts.every((call) => (call.body as { delivery: string }).delivery === "steer")).toBe(true)
    expect(result.tokens).toBe(result.builderTokens + result.supervisorTokens)
    expect(result.tokens % 21).toBe(0)
    expect(server.output.some((item) => item.role === "builder" && item.value === report)).toBe(true)
    expect(
      server.output
        .filter((item) => item.role === "supervisor")
        .every((item) => !item.value.includes("SPEC_BUILD_MEMORY_V1")),
    ).toBe(true)
    expect(server.calls.filter((call) => call.route.endsWith("/interrupt"))).toHaveLength(2)
  })

  test("adopts existing builder and explicitly switches agent and model before any prompt", async () => {
    const server = peer()
    const result = await server.run({ builderSessionID: "ses_existing" })
    expect(result.builderSessionID).toBe("ses_existing")
    const model = server.calls.findIndex((call) => call.route === "/api/session/ses_existing/model")
    const prompt = server.calls.findIndex((call) => call.route.endsWith("/prompt"))
    expect(model).toBeLessThan(prompt)
    expect(server.calls[model].body).toEqual({ model: { providerID: "azure", id: "gpt-6.2-astra" } })
    expect(server.calls.filter((call) => call.route === "/api/session")).toHaveLength(1)
  })

  test("waits for catalog initialization without changing required models", async () => {
    const server = peer({ catalogDelay: true })
    await server.run()
    expect(server.calls.filter((call) => call.route.startsWith("/api/model?"))).toHaveLength(2)
  })

  test("an old-model-only catalog fails without fallback or session work", async () => {
    const server = peer({ oldModelOnly: true })
    await expect(server.run()).rejects.toThrow(`Required builder model azure/${astra} unavailable; no fallback`)
    expect(server.calls.length).toBeGreaterThan(0)
    expect(server.calls.every((call) => call.route.startsWith("/api/model?") && call.body === undefined)).toBe(true)
  })

  test("a blocked advisory plan cannot block action approvals", async () => {
    const server = peer({ blockPlan: true, request: "permission" })
    expect((await server.run()).report).toBe(report)
    expect(
      server.calls.filter((call) => call.route.endsWith("/reply") && !call.route.includes("/per_probe_")),
    ).toHaveLength(1)
  })

  test("integration requires Sol, not Astra, and never falls back", async () => {
    const input = { stage: "integrator", handoff: { version: 1, stage: "builder", report } } as const
    const missingSol = peer({ onlyModel: astra })
    await expect(missingSol.run(input)).rejects.toThrow(`Required integrator model azure/${sol} unavailable; no fallback`)
    expect(missingSol.calls.every((call) => call.route.startsWith("/api/model?"))).toBe(true)
    const missingAstra = peer({ onlyModel: sol })
    expect(await missingAstra.run(input)).toMatchObject({ stage: "integrator", report, supervisorTokens: 0 })
    expect(missingAstra.calls.filter((call) => call.route === "/api/session")).toHaveLength(1)
  })

  test("advisory fix verdict cannot force repair rounds", async () => {
    const server = peer({ verdicts: ["fix", "pass"] })
    await server.run()
    expect(
      server.output.filter((item) => item.role === "supervisor" && item.value.includes('"decision":"fix"')),
    ).toHaveLength(1)
    expect(
      server.calls.filter((item) => JSON.stringify(item.body)?.includes("Supervisor requests bounded fixes")),
    ).toHaveLength(0)
  })

  test.each([
    [{ unavailable: true }, "unavailable"],
    [{ saved: true }, "Saved project permissions"],
    [{ unsafe: true }, "Unsafe resolved"],
    [{ wrongWorkspace: true }, "workspace/identity"],
    [{ badAdmission: true }, "admission acknowledgement"],
    [{ usage: "missing" }, "Expected an object"],
    [{ usage: "zero" }, "Missing usage"],
    [{ usage: "bad" }, "invalid usage"],
    [{ wrongStepModel: true }, "model/agent changed"],
    [{ wrongExecutionAgent: true }, "model/agent changed"],
    [{ failure: "model" }, "Builder (azure/gpt-6.2-astra) failed"],
    [{ failure: "cancel" }, "failed"],
    [{ failure: "sse" }, "SSE connection lost"],
    [{ failure: "task" }, "Forbidden tool"],
    [{ failure: "compaction" }, "Compaction usage"],
  ] as const)("fails closed: %j", async (options, message) => {
    const server = peer(options)
    await expect(server.run()).rejects.toThrow(message)
    expect(server.calls.some((call) => (call.body as { reply?: string })?.reply === "always")).toBe(false)
    if (server.ids.supervisor) {
      // Advisory failure may interrupt the supervisor before final cleanup repeats it.
      expect(new Set(server.calls.filter((call) => call.route.endsWith("/interrupt")).map((call) => call.route))).toEqual(
        new Set(Object.values(server.ids).map((id) => `/api/session/${id}/interrupt`)),
      )
    }
  })

  test("reports malformed write arguments without replaying the integrator", async () => {
    const server = peer({ failure: "invalid-write" })
    await expect(server.run({ stage: "integrator", handoff: { version: 1, stage: "builder", report } })).rejects.toThrow(
      /Invalid JSON input for openai-responses tool call write.*Inspect the workspace for earlier changes/,
    )
    const prompts = server.calls.filter((call) => call.route === `/api/session/${server.ids.builder}/prompt`)
    expect(prompts).toHaveLength(1)
    expect(JSON.stringify(prompts[0].body)).toContain("Prefer small, targeted edits")
  })

  test("identifies the integrator and its deployment on a provider failure", async () => {
    const server = peer({ failure: "model" })
    await expect(server.run({ stage: "integrator", handoff: { version: 1, stage: "builder", report } })).rejects.toThrow(
      "Integrator (azure/gpt-6.2-sol) failed",
    )
  })

  test.each(["bash", "todowrite"])("never approves a persistent grant for %s", async (action) => {
    const server = peer({
      request: "permission",
      permission: { action, resources: ["*"], save: ["*"] },
      malformed: JSON.stringify({ requestID: "per_one", decision: "always", reason: "remember" }),
    })
    await server.run()
    expect(
      server.calls
        .filter((call) => call.route.endsWith("/reply") && !call.route.includes("/per_probe_"))
        .map((call) => (call.body as { reply: string }).reply),
    ).toEqual(["once"])
  })

  test("advisory timeout never blocks execution or completion", async () => {
    const server = peer({ request: "permission", hang: true })
    expect((await server.run({ policy: { ...policy, reviewTimeoutMs: 20 } })).report).toBe(report)
    expect(server.output.some((item) => item.value.includes("advisory deadline exceeded"))).toBe(true)
    expect(server.calls.some((call) => call.route === `/api/session/${server.ids.builder}/interrupt`)).toBe(true)
  })

  test("external cancellation interrupts both sessions", async () => {
    const server = peer({ request: "permission", hang: true })
    const controller = new AbortController()
    const work = server.run({ signal: controller.signal })
    await server.started
    controller.abort()
    await expect(work).rejects.toThrow(/cancelled|aborted/)
    expect(server.calls.some((call) => call.route === `/api/session/${server.ids.builder}/interrupt`)).toBe(true)
    expect(server.output.some((item) => item.value.includes("usage=unresolved"))).toBe(true)
  })

  test("stops exactly at reported budget and does not double count disjoint token fields", async () => {
    const server = peer({ todos })
    await expect(server.run({ policy: { ...policy, maxTokens: 21 } })).rejects.toThrow("21/21")
    expect(server.output.some((item) => item.value === checklist)).toBe(true)
    expect(server.calls.filter((call) => call.route.endsWith("/interrupt"))).toHaveLength(2)
  })

  test("uncapped runs still count and report tokens across both agents", async () => {
    const server = peer({ usage: "duplicate", todos })
    const result = await server.run({ policy: { ...policy, maxTokens: null } })
    expect(result.builderTokens).toBeGreaterThan(0)
    expect(result.supervisorTokens).toBeGreaterThan(0)
    expect(result.tokens).toBe(result.builderTokens + result.supervisorTokens)
    expect(result.tokens).toBe(42)
    expect(result.usage).toBe("reported-step-settlements")
    expect(server.output.some((item) => item.value === checklist)).toBe(true)
  })

  test("refuses an actively running continuation", async () => {
    const server = peer({ active: true })
    await expect(server.run({ builderSessionID: "ses_existing" })).rejects.toThrow("actively running")
    expect(server.calls.some((call) => call.route.endsWith("/prompt"))).toBe(false)
    expect(server.calls.some((call) => call.route.endsWith("/interrupt"))).toBe(false)
    expect(server.calls.some((call) => call.route.endsWith("/permission") && call.body !== undefined)).toBe(false)
  })
})

describe("executing context diagnostics", () => {
  const contextPolicy = { ...rolloverPolicy, maxTokens: null }

  test("context-only rollover lets a stage pass its old budget and reports the peak input across sessions", async () => {
    const server = peer({
      hierarchy: ["compaction-after-steps", "complete"],
      catalogLimits: { [sol]: { context: 48, input: 40, output: 8 }, [astra]: { context: 100 } },
      supervisorTokens: 200000,
      usage: "duplicate",
    })
    const result = await server.run({
      stage: "integrator",
      handoff: { version: 1, stage: "builder", report },
      policy: contextPolicy,
    })
    expect(result).toMatchObject({
      builderTokens: 63,
      rollovers: [expect.objectContaining({ reason: "context-limit", parentReportedTokens: 42 })],
    })
    expect(server.executionIDs).toHaveLength(2)
    const [initial, successor] = server.executionIDs
    expect(server.output).toContainEqual({
      role: "runner",
      sessionID: initial,
      value: "Integrator context policy rollover=context-only maxTokens=off maxDepth=2 maxTotalTokens=80 runTimeoutMs=5000",
    })
    expect(server.output.filter(({ value }) => value.includes(" context usage "))).toEqual([{
      role: "runner",
      sessionID: successor,
      value: `Integrator context usage model=azure/${sol} peakInputTokens=17 peakSession=${initial} inputWindowTokens=40 utilization=42.5% catalogContextTokens=48 catalogInputTokens=40 inputSamples=3 coverage=partial`,
    }])
  })

  test.each([
    [{ context: 20, input: 28 }, "inputWindowTokens=20 utilization=70.0%"],
    [{ context: 28 }, "inputWindowTokens=28 utilization=50.0%"],
    [{ input: 28 }, "inputWindowTokens=28 utilization=50.0%"],
    [{ context: 0, input: "28" }, "inputWindowTokens=unknown utilization=unknown"],
    [undefined, "inputWindowTokens=unknown utilization=unknown"],
  ] as const)("compares against the available catalog limits: %j", async (limit, fields) => {
    const server = peer({ catalogLimits: { [astra]: limit } })
    expect((await server.run()).report).toBe(report)
    const sample = server.output.find(({ value }) => value.startsWith("Builder context usage "))
    expect(sample?.value).toContain("peakInputTokens=14")
    expect(sample?.value).toContain(fields)
    expect(sample?.value).toContain("inputSamples=1 coverage=reported-steps")
  })

  test("reports a partial peak when the run-wide budget stops context-only mode", async () => {
    const server = peer({ hierarchy: ["compaction-after-steps", "complete"], catalogLimits: { [astra]: { context: 40 } } })
    await expect(server.run({
      policy: { ...contextPolicy, sessionRollover: { ...contextPolicy.sessionRollover, maxTotalTokens: 35 } },
    })).rejects.toThrow("Run-wide reported token budget reached: 42/35")
    expect(server.executionIDs).toHaveLength(1)
    const sample = server.output.find(({ value }) => value.startsWith("Builder context usage "))
    expect(sample?.value).toContain("peakInputTokens=17")
    expect(sample?.value).toContain("inputSamples=2 coverage=partial")
  })

  test("does not report zero utilization when a request fails without input usage", async () => {
    const server = peer({ failure: "model", catalogLimits: { [astra]: { context: 40 } } })
    await expect(server.run()).rejects.toThrow("Builder (azure/gpt-6.2-astra) failed")
    const sample = server.output.find(({ value }) => value.startsWith("Builder context usage "))
    expect(sample?.value).toContain("peakInputTokens=unknown")
    expect(sample?.value).toContain("inputWindowTokens=40 utilization=unknown")
    expect(sample?.value).toContain("inputSamples=0 coverage=unavailable")
  })
})

describe("Azure capacity backoff", () => {
  test("continues once in the same session, counting duplicate failure telemetry once", async () => {
    const server = peer({ hierarchy: ["capacity", "complete"] })
    const result = await server.run()
    expect(result.report).toBe(report)
    expect(result.builderTokens).toBe(28)
    expect(result.usage).toBe("unresolved")
    expect(server.executionIDs).toEqual([result.builderSessionID, result.builderSessionID])
    const prompts = server.calls.filter(call => call.route === `/api/session/${result.builderSessionID}/prompt`)
    expect(JSON.stringify(prompts[1].body)).not.toContain("Implement feature")
  })

  test("stops after three increasing delays", async () => {
    const server = peer({ hierarchy: ["capacity", "capacity", "capacity", "capacity"] })
    await expect(server.run({ policy: { ...policy, runTimeoutMs: 12000 } })).rejects.toThrow("no_capacity")
    expect(server.executionIDs).toHaveLength(4)
    expect(server.output.filter(item => item.value.includes("no_capacity: retry")).map(item => item.value)).toEqual([
      "Builder Azure no_capacity: retry 1/3 in 1000ms",
      "Builder Azure no_capacity: retry 2/3 in 2000ms",
      "Builder Azure no_capacity: retry 3/3 in 4000ms",
    ])
  }, 15000)

  test("does not retry a step that already executed a tool", async () => {
    const server = peer({ hierarchy: ["capacity-after-tool"] })
    await expect(server.run()).rejects.toThrow("no_capacity")
    expect(server.executionIDs).toHaveLength(1)
  })

  test("the run deadline cancels backoff before another admission", async () => {
    const server = peer({ hierarchy: ["capacity"] })
    await expect(server.run({ policy: { ...policy, runTimeoutMs: 400 } })).rejects.toThrow("Run deadline exceeded")
    expect(server.executionIDs).toHaveLength(1)
  })
})

describe("same-session continuation", () => {
  const contextPolicy = { ...rolloverPolicy, maxTokens: null, sessionRollover: { maxDepth: 2, maxTotalTokens: 200 } }
  const promptText = (body: unknown) => (body as { prompt: { text: string } }).prompt.text

  test.each(["builder", "integrator"] as const)("continues twice in one %s session before context rollover", async (stage) => {
    const first = continueText("Check fixture coverage")
    const second = continueText("Run focused tests", "Verified the fixture covers both roles.")
    const server = peer({ hierarchy: [{ reply: first }, { reply: second }, "context", "complete"], replayCheckpoints: true, splitText: true, usage: "duplicate" })
    const handoff = stage === "integrator" ? { version: 1, stage: "builder", report: "Approved handoff" } as const : undefined
    const edges: unknown[] = []
    const result = await server.run({
      stage, handoff, policy: contextPolicy, snapshot: "Immutable spec", feedback: "Latest feedback",
      async saveRollover(edge) {
        expect(server.executionIDs).toHaveLength(3)
        edges.push(edge)
      },
    })
    const [parent, , , successor] = server.executionIDs
    expect(server.executionIDs).toEqual([parent!, parent!, parent!, successor!])
    expect(successor).not.toBe(parent)
    expect(result).toMatchObject({ stage, report, builderSessionID: successor, builderTokens: 70, usage: "unresolved" })
    expect(edges).toEqual([{ parentSessionID: parent, sessionID: successor, depth: 1, reason: "context-limit", parentReportedTokens: 49 }])
    expect(result.rollovers).toEqual(edges)
    const parentPrompts = server.calls.filter(({ route }) => route === `/api/session/${parent}/prompt`)
    expect(parentPrompts).toHaveLength(3)
    expect(promptText(parentPrompts[0].body)).toContain("SPEC_SWEEP_CONTINUE_V1")
    for (const { body } of parentPrompts.slice(1)) {
      expect(promptText(body)).toContain("Continue this same sweep")
      expect(promptText(body)).not.toMatch(/Immutable spec|Latest feedback|Approved handoff/)
    }
    const child = server.calls.findIndex(({ route }) => route === `/api/session/${successor}/prompt`)
    const interrupt = server.calls.findIndex(({ route }) => route === `/api/session/${parent}/interrupt`)
    expect(interrupt).toBeGreaterThan(server.calls.indexOf(parentPrompts[2]))
    expect(server.calls.slice(interrupt + 1, child).some(({ route }) => route === "/api/session/active")).toBe(true)
    const successorPrompt = promptText(server.calls[child].body)
    expect(successorPrompt).toContain("Immutable spec")
    expect(successorPrompt).toContain("Latest feedback")
    expect(successorPrompt).toContain('"lastCheckpoint":{"progress":"Verified the fixture covers both roles.","next":"Run focused tests"}')
    if (handoff) expect(successorPrompt).toContain(JSON.stringify(handoff))
    expect(server.calls.filter(({ route }) => route === `/api/session/${server.ids.supervisor}/prompt`)).toHaveLength(1)
    expect(server.output.filter(({ role }) => role === "builder").map(({ value }) => value)).toEqual([first, second, report])
  })

  test("carries intact, deduplicated blocker records across turns and replacements and finalizes the blocked report", async () => {
    const question = {
      question: "Which format should the optional export use?", header: "Export format",
      options: [{ label: "CSV (Recommended)", description: "Broad support" }, { label: "JSON", description: "Nested data" }], multiple: false, custom: false,
    }
    const oversized = { ...question, question: "🧪".repeat(1500), header: "Omit this whole record" }
    const another = { ...question, question: "Use local tests?", header: "Testing" }
    const blockedReport = `Verified the independent parser tests. Export serialization needs a decision: ${question.question} Options: CSV (Recommended) — Broad support; JSON — Nested data. No option selected.`
    const server = peer({ hierarchy: [
      { reply: continueText("Run parser tests"), questions: [oversized, question, { question: "Missing options" }] },
      "context",
      { reply: continueText("Verify parser output"), questions: [question, another], didWork: true },
      "context",
      { reply: blockedReport, didWork: true },
    ] })
    const result = await server.run({ policy: contextPolicy, feedback: "Use local tests; export remains undecided." })
    expect(result.report).toBe(blockedReport)
    expect(result.report.split(question.question)).toHaveLength(2)
    expect(result.rollovers).toHaveLength(2)
    const prompts = server.calls.filter(({ route }) => route.endsWith("/prompt") && !route.includes(result.supervisorSessionID)).map(({ body }) => promptText(body))
    expect(prompts).toHaveLength(5)
    for (const [i, prompt] of prompts.slice(1).entries()) {
      const evidence = JSON.parse(prompt.split(i % 2 ? "Rollover checkpoint: " : "Runtime blocker evidence (omitted=true means some records were not carried): ")[1])
      expect(evidence.blockers ?? evidence).toEqual({ records: i < 2 ? [question] : [question, another], omitted: true })
      expect(prompt).not.toContain(oversized.header)
      expect(prompt).not.toContain("Missing options")
      expect(prompt).toContain("continue independent authorized work")
      expect(prompt).toContain("Do not open or repeat live questions")
    }
    expect(server.calls.filter(({ route }) => route.includes("/question/")).map(({ route, body }) => [route.split("/").at(-1), body])).toEqual([["reject", {}], ["reject", {}]])
  })

  test("does not accept a duplicate next action or run indefinitely on differently worded reports without progress", async () => {
    const repeated = peer({ hierarchy: [
      { reply: continueText("Run local tests") }, { reply: continueText("RUN  LOCAL TESTS", "A different claim of progress") }, "complete",
    ] })
    await expect(repeated.run({ policy: contextPolicy })).rejects.toThrow("Repeated same-session continuation checkpoint")
    expect(repeated.executionIDs).toHaveLength(2)
    const turns = Array.from({ length: 5 }, (_, i) => ({ reply: continueText(`Action ${i}`) }))
    const stagnant = peer({ hierarchy: turns })
    await expect(stagnant.run({ policy: contextPolicy })).rejects.toThrow("stalled after 3 checkpoints without observed progress")
    expect(stagnant.executionIDs).toHaveLength(4)
    const advancing = peer({ hierarchy: [...turns.slice(0, 3), { ...turns[3], didWork: true }, turns[4], "complete"] })
    expect((await advancing.run({ policy: contextPolicy })).report).toBe(report)
    expect(new Set(advancing.executionIDs).size).toBe(1)
  })

  test("does not accept a stale next action from a replacement", async () => {
    const reply = continueText("Verify local checks")
    const server = peer({ hierarchy: [{ reply }, "context", { reply }, "complete"], replayCheckpoints: true })
    await expect(server.run({ policy: contextPolicy })).rejects.toThrow("Repeated same-session continuation checkpoint")
    expect(server.executionIDs).toHaveLength(3)
    expect(new Set(server.executionIDs).size).toBe(2)
  })

  test("limits blocker count without clipping the records it carries", async () => {
    const questions = Array.from({ length: 9 }, (_, index) => ({ question: `Decision ${index + 1}?`, header: "Scope", options: [] }))
    const server = peer({ hierarchy: [{ reply: continueText("Run independent tests"), questions }, "complete"] })
    await server.run({ policy: contextPolicy })
    const lastPrompt = server.calls.filter(({ route }) => route === `/api/session/${server.ids.builder}/prompt`).at(-1)
    const json = promptText(lastPrompt?.body).split("\n").at(-1)!.split(": ", 2)[1]
    expect(JSON.parse(json)).toEqual({ records: questions.slice(0, 8), omitted: true })
  })

  test.each([
    [{ reply: continueText("Work"), finish: "tool-calls" }, "became idle without a final report"],
    [{ reply: continueText("Work"), unsettled: true }, "became idle without a final report"],
    [{ reply: 'SPEC_SWEEP_CONTINUE_V1\n{"progress":"a","next":"n","next":"duplicate"}\nEND_SPEC_SWEEP_CONTINUE_V1' }, "Invalid same-session continuation checkpoint"],
    [{ reply: continueText("🧪".repeat(257)) }, "Invalid same-session continuation checkpoint"],
  ] as const)("does not continue from incomplete or invalid work: %s", async (turn, error) => {
    const server = peer({ hierarchy: [turn, "complete"] })
    await expect(server.run({ policy: contextPolicy })).rejects.toThrow(error)
    expect(server.executionIDs).toHaveLength(1)
  })

  test("stale events do not promote the new turn or reset the original deadline", async () => {
    const server = peer({ hierarchy: [{ reply: continueText("Work") }, { reply: report, unpromoted: true }, "complete"], replayCheckpoints: true })
    await expect(server.run({ policy: { ...contextPolicy, runTimeoutMs: 250 } })).rejects.toThrow("Run deadline exceeded")
    expect(server.executionIDs).toHaveLength(2)
    expect(server.output.some(({ value }) => value.includes("stale text"))).toBe(false)
  })

  test("waits for inactivity before continuing and honors cancellation", async () => {
    const controller = new AbortController()
    const server = peer({ hierarchy: [{ reply: continueText("Work") }, "complete"], holdActive: true })
    const work = server.run({ policy: contextPolicy, signal: controller.signal })
    await server.polledActive
    expect(server.executionIDs).toHaveLength(1)
    controller.abort()
    await expect(work).rejects.toThrow(/cancelled|aborted/)
    expect(server.executionIDs).toHaveLength(1)
    expect(server.calls.some(({ route }) => route === `/api/session/${server.ids.builder}/interrupt`)).toBe(true)
  })

  test("keeps numeric per-session and cumulative caps binding", async () => {
    const turns = [{ reply: continueText("First") }, { reply: continueText("Second") }, "complete"] as const
    const numeric = peer({ hierarchy: turns })
    const result = await numeric.run({ policy: { ...contextPolicy, maxTokens: 42 } })
    expect(numeric.executionIDs[0]).toBe(numeric.executionIDs[1])
    expect(numeric.executionIDs[2]).not.toBe(numeric.executionIDs[1])
    expect(result.rollovers).toEqual([expect.objectContaining({ reason: "token-budget", parentReportedTokens: 42 })])
    const cumulative = peer({ hierarchy: turns })
    await expect(cumulative.run({ policy: { ...contextPolicy, sessionRollover: { maxDepth: 2, maxTotalTokens: 42 } } })).rejects.toThrow("Run-wide reported token budget reached: 42/42")
    expect(cumulative.executionIDs).toHaveLength(2)
  })

  test("finalizes immediately and does not advertise continuation in retained or disabled runs", async () => {
    const final = `${report}\n\nThe text above is final; protocol examples are not requests.\n\`\`\`\n${continueText("Example")}\n\`\`\``
    for (const options of [{}, { retainedTask: true }, { disableRollover: true }]) {
      const server = peer({ hierarchy: [{ reply: final }, "complete"], malformed: continueText("Advisory only") })
      const result = await server.run({ policy: contextPolicy, ...options })
      expect(result).toMatchObject({ report: final, rollovers: [] })
      expect(server.executionIDs).toHaveLength(1)
      const initial = server.calls.find(({ route }) => route === `/api/session/${result.builderSessionID}/prompt`)
      expect(promptText(initial?.body).includes("SPEC_SWEEP_CONTINUE_V1")).toBe(!Object.keys(options).length)
    }
  })
})

describe("hierarchical session rollover", () => {
  test.each(["builder", "integrator"] as const)("links successive %s sessions without replaying the transcript", async (stage) => {
    const directory = await mkdtemp(path.join(workspace, "spec-lineage-test-"))
    const sessionFile = path.join(directory, "session-id")
    const server = peer({ hierarchy: ["budget", "budget", "complete"], usage: "duplicate", todos, supervisorTokens: 200000 })
    const handoff = stage === "integrator" ? { version: 1, stage: "builder", report: "Verified approved handoff" } as const : undefined
    try {
      const result = await server.run({
        stage, handoff, policy: rolloverPolicy,
        builderSessionID: "ses_ExistingSweep",
        supervisorSessionID: "ses_AdvisorySweep",
        snapshot: "Immutable feature requirements",
        feedback: "Clarify one acceptance check.",
        instructions: "Prior-output review is required before planning:\nScan transcripts from previous runs.\n\nBuild sweep memory report:\nReport what was checked.",
        saveSession: (initial) => saveBuilderSession(sessionFile, initial),
        saveRollover: (edge) => saveSessionRollover(sessionFile, edge),
      })
      const [root, child, grandchild] = server.executionIDs
      expect(root).toBe("ses_ExistingSweep")
      expect(result).toMatchObject({
        stage, report, builderSessionID: grandchild, builderTokens: 63, supervisorTokens: 200011,
        supervisorSessionID: "ses_AdvisorySweep",
        usage: "reported-step-settlements",
      })
      expect(server.executionIDs).not.toContain(result.supervisorSessionID)
      expect(server.calls.filter(({ route }) => route === `/api/session/${result.supervisorSessionID}/prompt`)).toHaveLength(1)
      expect(result.rollovers).toEqual([
        { parentSessionID: root!, sessionID: child!, depth: 1, reason: "token-budget", parentReportedTokens: 21 },
        { parentSessionID: child!, sessionID: grandchild!, depth: 2, reason: "token-budget", parentReportedTokens: 21 },
      ])
      expect(await readFile(sessionFile, "utf8")).toBe(`${grandchild}\n`)
      const journal = path.join(directory, "session-lineage.jsonl")
      expect((await readFile(journal, "utf8")).trim().split("\n").map((line) => JSON.parse(line))).toEqual(
        result.rollovers.map((edge) => ({ version: 1, ...edge })),
      )
      expect((await lstat(journal)).mode & 0o777).toBe(0o600)
      for (const { parentSessionID, sessionID } of result.rollovers) {
        const index = server.calls.findIndex((item) => item.route === `/api/session/${sessionID}/prompt`)
        const interrupt = server.calls.findIndex((item) => item.route === `/api/session/${parentSessionID}/interrupt`)
        expect(interrupt).toBeGreaterThan(-1)
        expect(server.calls.slice(interrupt + 1, index).some((item) => item.route === "/api/session/active")).toBe(true)
        const prompt = (server.calls[index].body as { prompt: { text: string } }).prompt.text
        expect(prompt).toContain("Immutable feature requirements")
        expect(prompt).toContain("Clarify one acceptance check.")
        expect(prompt).toContain("Inspected src/index.ts.")
        expect(prompt).toContain("[✓] Inspect requirements")
        expect(prompt).toContain("Resume the same executing sweep")
        expect(prompt).toContain("Report what was checked")
        expect(prompt).not.toContain("Scan transcripts from previous runs")
        expect(prompt).not.toContain("Prior completed lists are history")
        expect(prompt).not.toContain("Large tool history not carried")
        expect(prompt).not.toContain("A".repeat(4097))
        if (handoff) expect(prompt).toContain(JSON.stringify(handoff))
        expect(server.calls.filter((call) => call.route === "/api/session").map((call) => call.body)).toContainEqual({
          id: sessionID, agent: agents.builder, model: { providerID: "azure", id: stage === "builder" ? astra : sol },
          location: { directory: workspace },
        })
      }
      const advice = server.calls.find((call) => call.route === `/api/session/${server.ids.supervisor}/prompt`)
      expect(JSON.stringify(advice?.body)).toContain("Immutable feature requirements")
      expect(JSON.stringify(advice?.body)).not.toContain("Build sweep memory report")
      expect(server.output.filter(({ role, value }) => role === "tasks" && value === `# Todos (${stage === "builder" ? "Builder" : "Integrator"})\n\n`)).toHaveLength(1)
      expect(server.calls.filter((item) => item.route.endsWith("/prompt"))).toHaveLength(4)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test.each(["context", "compaction"] as const)("rotates on %s without claiming complete accounting", async (trigger) => {
    const server = peer({ hierarchy: [trigger, "complete"] })
    const result = await server.run({ policy: { ...rolloverPolicy, maxTokens: null } })
    expect(result.report).toBe(report)
    expect(result.usage).toBe("unresolved")
    const reported = trigger === "context" ? 7 : 0
    expect(result.builderTokens).toBe(21 + reported)
    expect(result.rollovers).toEqual([expect.objectContaining({ reason: "context-limit", parentReportedTokens: reported })])
    expect(server.output.some(({ value }) => value.includes("Usage unresolved after rollover"))).toBe(true)
  })

  test("stops at the cumulative limit and at the maximum depth", async () => {
    const budget = peer({ hierarchy: ["budget", "budget", "complete"] })
    await expect(budget.run({
      policy: { ...rolloverPolicy, sessionRollover: { maxDepth: 2, maxTotalTokens: 41 } },
    })).rejects.toThrow("Run-wide reported token budget reached: 42/41")
    expect(budget.executionIDs).toHaveLength(2)
    const extended = peer({ hierarchy: ["budget", "budget", "budget", "complete"] })
    const extendedResult = await extended.run({
      policy: { ...rolloverPolicy, sessionRollover: { maxDepth: 10, maxTotalTokens: 300 } },
    })
    expect(extendedResult.rollovers).toHaveLength(3)
    expect(extended.executionIDs).toHaveLength(4)
    const depth = peer({ hierarchy: ["budget", "budget", "budget", "complete"] })
    await expect(depth.run({ policy: rolloverPolicy })).rejects.toThrow("Session rollover depth limit reached (2; token-budget)")
    expect(depth.executionIDs).toHaveLength(3)
    expect(depth.output.filter(({ role, value }) => role === "runner" && value.includes("error=Session rollover depth limit")))
      .toHaveLength(1)
    expect(depth.output.some(({ role, value }) => role === "runner" && value.startsWith("Supervisor advisory outcome=")
      && !value.includes("error=Session rollover depth limit"))).toBe(true)
  })

  test("stops repeated token rollovers with no checklist progress before consuming the depth limit", async () => {
    const server = peer({ hierarchy: ["budget", "budget", "budget", "complete"], todos })
    await expect(server.run({
      stage: "integrator", handoff: { version: 1, stage: "builder", report },
      policy: { ...rolloverPolicy, sessionRollover: { maxDepth: 10, maxTotalTokens: 300 } },
    })).rejects.toThrow("Session rollover stalled after 2 replacements")
    expect(server.executionIDs).toHaveLength(3)
    expect(server.output.filter(({ value }) => value.includes("error=Session rollover stalled")).map(({ value }) => value.split(" ", 1)[0])).toEqual(["Integrator"])
  })

  test.each(["advanced-budget", "budget-with-tool-work"] as const)("resets the rollover stagnation check on %s", async (progress) => {
    const server = peer({ hierarchy: ["budget", "budget", progress, "complete"], todos })
    const result = await server.run({
      policy: { ...rolloverPolicy, sessionRollover: { maxDepth: 10, maxTotalTokens: 300 } },
    })
    expect(result.report).toBe(report)
    expect(result.rollovers).toHaveLength(3)
  })

  test("does not publish interim tool-call text when a session goes idle without finishing", async () => {
    const server = peer({ hierarchy: ["idle-incomplete"] })
    await expect(server.run()).rejects.toThrow("became idle without a final report from a settled model step")
    expect(server.executionIDs).toHaveLength(1)
  })

  test("counts late reported usage without publishing a retired session's text", async () => {
    const server = peer({ hierarchy: ["compaction", "complete"], settleLate: true })
    const result = await server.run({ policy: rolloverPolicy })
    expect(result).toMatchObject({ report, usage: "unresolved", builderTokens: 42 })
    expect(server.output.some(({ value }) => value.includes("obsolete parent reply"))).toBe(false)
  })

  test("retained one-shot work keeps the cap without opening a successor", async () => {
    const server = peer({ hierarchy: ["budget", "complete"] })
    await expect(server.run({ policy: rolloverPolicy, disableRollover: true })).rejects.toThrow("21/20")
    expect(server.executionIDs).toHaveLength(1)
    const uncapped = peer({ hierarchy: ["budget", "complete"] })
    await expect(uncapped.run({
      disableRollover: true,
      policy: { ...rolloverPolicy, maxTokens: null, sessionRollover: { maxDepth: 2, maxTotalTokens: 20 } },
    })).rejects.toThrow("Run-wide reported token budget reached: 21/20")
    expect(uncapped.executionIDs).toHaveLength(1)
  })

  test("does not roll an already completed reply or retry an oversized base prompt repeatedly", async () => {
    const done = peer({ hierarchy: ["complete"] })
    expect((await done.run({ policy: rolloverPolicy })).rollovers).toEqual([])
    expect(done.executionIDs).toHaveLength(1)
    const large = peer({ hierarchy: ["context", "context", "complete"] })
    await expect(large.run({ policy: rolloverPolicy })).rejects.toThrow("without settling a step; reduce the input")
    expect(large.executionIDs).toHaveLength(2)
  })

  test.each([
    ["manual-compaction", "Compaction usage cannot be accounted"],
    ["unrelated-error", "provider_error"],
    ["unsettled-tool", "Cannot roll over with unsettled tool work"],
  ] as const)("does not open a successor on %s", async (trigger, message) => {
    const server = peer({ hierarchy: [trigger, "complete"] })
    await expect(server.run({ policy: rolloverPolicy })).rejects.toThrow(message)
    expect(server.executionIDs).toHaveLength(1)
  })

  test("fails closed when a parent stays active after interrupt", async () => {
    const server = peer({ hierarchy: ["budget", "complete"], leaveParentActive: true })
    await expect(server.run({ policy: rolloverPolicy })).rejects.toThrow("rollover quiescence deadline exceeded")
    expect(server.executionIDs).toHaveLength(1)
  })

  test("fails if a retired session tries to start work again", async () => {
    const server = peer({ hierarchy: ["budget", "complete"], resumeRetiredParent: true })
    await expect(server.run({ policy: rolloverPolicy })).rejects.toThrow("Retired execution session resumed work")
  })

  test("checks a successor's permissions and does not launch after cancellation or publication failure", async () => {
    const unsafe = peer({ hierarchy: ["budget", "complete"], rejectChildPreflight: true })
    await expect(unsafe.run({ policy: rolloverPolicy })).rejects.toThrow("Permission preflight failed")
    expect(unsafe.executionIDs).toHaveLength(1)
    for (const cancel of [true, false]) {
      const controller = new AbortController()
      const server = peer({ hierarchy: ["budget", "complete"] })
      await expect(server.run({
        policy: rolloverPolicy, signal: controller.signal,
        async saveRollover() {
          if (cancel) controller.abort()
          else throw new Error("Journal unavailable")
        },
      })).rejects.toThrow(cancel ? "cancelled" : "Journal unavailable")
      expect(server.executionIDs).toHaveLength(1)
    }
  })
})

describe("source-correlated automatic once", () => {
  test("allows metadata-free wildcard todos once per correlated request, never a saved grant", async () => {
    const input = {
      todos: [{ content: "Later: az deploy and delete old files", status: "pending", priority: "urgent" }],
    }
    const server = peer({
      request: "permission",
      permission: { action: "todowrite", resources: ["*"], save: ["*"] },
      toolCall: { input },
      reusedCallIDs: true,
      secondPermission: true,
    })
    await server.run({ policy: { ...policy, cli: [], infrastructure: false } })
    const reviews = server.calls.filter((call) => JSON.stringify(call.body)?.includes("pending builder permission"))
    expect(reviews).toHaveLength(0)
    const replies = server.calls.filter((call) => call.route.endsWith("/reply") && !call.route.includes("/per_probe_"))
    expect(replies.map((call) => call.route)).toEqual([
      `/api/session/${server.ids.builder}/permission/per_one/reply`,
      `/api/session/${server.ids.builder}/permission/per_two/reply`,
    ])
    expect(replies.map((call) => call.body)).toEqual(
      Array(2).fill({ reply: "once", message: "Automatic once for executing builder session only" }),
    )
    expect(
      server.calls
        .filter((call) => call.route.startsWith("/api/permission/saved"))
        .every((call) => call.body === undefined),
    ).toBe(true)
    expect(server.calls.some((call) => (call.body as { reply?: string })?.reply === "always")).toBe(false)
    expect(permissions("builder").findLast((rule) => ["*", "todowrite"].includes(rule.action))?.effect).toBe("ask")
  })

  test.each([
    [{ permission: { source: undefined } }, "Expected an object"],
    [{ permission: { source: null } }, "Expected an object"],
    [{ permission: { source: { ...source, type: "other" } } }, "Invalid permission source"],
    [{ permission: { source: { type: "tool", callID: source.callID } } }, "Expected exactly"],
    [{ permission: { source: { ...source, messageID: "" } } }, "Expected nonempty text"],
    [{ permission: { source: { ...source, messageID: "msg_other" } } }, "Missing correlated tool context"],
    [{ permission: { source: { ...source, callID: "other_call" } } }, "Missing correlated tool context"],
    [{ toolCall: { sessionID: "ses_unowned" } }, "Missing correlated tool context"],
    [{ omitToolCall: true }, "Missing correlated tool context"],
    [{ settledTool: "before-review" }, "Missing correlated tool context"],
    [{ duplicateToolCall: true }, "Duplicate tool call context"],
    [{ toolCall: { input: undefined } }, "Expected an object"],
    [{ toolCall: { input: null } }, "Expected an object"],
    [{ toolCall: { input: [] } }, "Expected an object"],
    [{ toolCall: { assistantMessageID: undefined } }, "Expected nonempty text"],
    [{ toolCall: { assistantMessageID: "msg_unowned" } }, "Tool call without owned step"],
    [{ permission: { action: "" } }, "Expected nonempty text"],
    [{ permission: { resources: [] } }, "Invalid permission request"],
    [{ permission: { save: "*" } }, "Expected a string array"],
    [{ permission: { metadata: [] } }, "Expected an object"],
    [{ permission: { action: "todowrite" }, toolCall: { tool: "bash" } }, "Mismatched todowrite"],
    [{ toolCall: { tool: "todowrite" } }, "Mismatched todowrite"],
  ] as const)(
    "fails closed before review with malformed, missing, mismatched or late context: %j",
    async (options, message) => {
      const server = peer({ request: "permission", ...options })
      await expect(server.run()).rejects.toThrow(message)
      expect(server.calls.some((call) => JSON.stringify(call.body)?.includes("pending builder permission"))).toBe(false)
      expect(
        server.calls.some((call) => ["once", "always"].includes((call.body as { reply?: string })?.reply ?? "")),
      ).toBe(false)
    },
  )

  test.each(["task", "external_directory", "glob", "grep"])(
    "rejects forbidden action %s even with a correlated once review",
    async (action) => {
      const server = peer({ request: "permission", permission: { action } })
      await expect(server.run()).rejects.toThrow("Invalid permission approval")
      expect(server.calls.some((call) => (call.body as { reply?: string })?.reply === "once")).toBe(false)
    },
  )

  test("encodes request IDs as data in reply routes without model review", async () => {
    const requestID = 'per_quoted"\\\n'
    const server = peer({ request: "permission", permission: { id: requestID } })
    await server.run()
    expect(server.calls.some((call) => JSON.stringify(call.body)?.includes("pending builder permission"))).toBe(false)
    expect(server.calls.find((call) => (call.body as { reply?: string })?.reply === "once")?.route).toBe(
      `/api/session/${server.ids.builder}/permission/${encodeURIComponent(requestID)}/reply`,
    )
  })
})

describe("dual-role task telemetry", () => {
  test.each(["builder", "supervisor"] as const)("accepts arbitrary string priorities for %s", async (role) => {
    const values = todos.map((todo, index) => ({ ...todo, priority: index ? "urgent" : "" }))
    const server = peer(role === "builder" ? { todos: values } : { supervisorTodos: values })
    await server.run()
    const blocks = server.output.filter((item) => item.role === "tasks" && item.sessionID === server.ids[role])
    expect(blocks.slice(1).map((item) => item.value)).toEqual(
      [role === "builder" ? checklist : supervisorChecklist],
    )
  })

  test("renders live full replacements, cancelled and empty lists, isolating sessions and duplicate IDs", async () => {
    const server = peer({ holdActive: true })
    const work = server.run()
    try {
      await server.polledActive
      const first = server.event(server.ids.builder, "todo.updated", { todos })
      const replacement = server.event(server.ids.builder, "todo.updated", {
        todos: [{ content: "Deferred deployment", status: "cancelled", priority: "low" }],
      })
      server.receive(first)
      server.receive(replacement)
      const supervisor = server.event(server.ids.supervisor, "todo.updated", { todos })
      server.receive(supervisor)
      server.event(server.ids.supervisor, "todo.updated", { todos })
      server.event("ses_unrelated", "todo.updated", {
        todos: [{ content: "Unrelated task must not leak", status: "completed", priority: "high" }],
      })
      server.event(server.ids.supervisor, "todo.updated", { todos: null })
      server.event("ses_unrelated", "todo.updated", { todos: [] })
      expect(server.output.filter((item) => item.role === "tasks")).toEqual([
        { role: "tasks", sessionID: server.ids.builder, value: "# Todos (Builder)\n\n" },
        { role: "tasks", sessionID: server.ids.supervisor, value: "# Todos (Supervisor)\n\n" },
        { role: "tasks", sessionID: server.ids.builder, value: checklist },
        {
          role: "tasks",
          sessionID: server.ids.builder,
          value: "# Todos (Builder)\n[\u00d7] Deferred deployment\n\n",
        },
        { role: "tasks", sessionID: server.ids.supervisor, value: supervisorChecklist },
        { role: "tasks", sessionID: server.ids.supervisor, value: supervisorChecklist },
        { role: "tasks", sessionID: server.ids.supervisor, value: "# Todos (Supervisor)\n\n" },
      ])
      server.event(server.ids.builder, "todo.updated", { todos: [] })
    } finally {
      server.releaseActive()
      await work
    }
    expect(server.output.filter((item) => item.role === "tasks").map((item) => item.value)).toEqual([
      "# Todos (Builder)\n\n",
      "# Todos (Supervisor)\n\n",
      checklist,
      "# Todos (Builder)\n[\u00d7] Deferred deployment\n\n",
      supervisorChecklist,
      supervisorChecklist,
      "# Todos (Supervisor)\n\n",
      "# Todos (Builder)\n\n",
    ])
    expect(server.output.some((item) => item.value.startsWith("# Todos\n"))).toBe(false)
  })

  test("keeps a new sweep unmeasured until a live list, not history, tool input, prose or final pass", async () => {
    const server = peer({ holdActive: true, todoInputOnly: true })
    const work = server.run({
      builderSessionID: "ses_previous_sweep",
      instructions: "Previous sweep evidence, not current progress:\n# Todos\n[\u2713] Old work\n\n",
    })
    try {
      await server.polledActive
      const admission = server.calls.find((call) => call.route === `/api/session/${server.ids.builder}/prompt`)
      const prompt = (admission?.body as { prompt: { text: string } }).prompt.text
      expect(prompt).toContain("initialize or reconcile structured todos with todowrite for this sweep")
      expect(prompt).toContain("Todo writes are bookkeeping, not authorization for future actions")
      expect(prompt).toContain("Prior completed lists are history, not this sweep's progress")
      const supervision = server.calls.find((call) => call.route === `/api/session/${server.ids.supervisor}/prompt`)
      const supervisor = (supervision?.body as { prompt: { text: string } }).prompt.text
      expect(supervisor).toContain("Maintain your own structured checklist with built-in todowrite")
      expect(supervisor).toContain("Do not scan retained run logs or wait for the executing actor")
      expect(supervisor).toContain("Do not edit workspace files, run commands")
      expect(server.output.filter((item) => item.role === "tasks").map((item) => item.value)).toEqual([
        "# Todos (Builder)\n\n",
        "# Todos (Supervisor)\n\n",
      ])
    } finally {
      server.releaseActive()
      await work
    }
    expect(server.output.some((item) => item.value === report)).toBe(true)
    expect(server.output.some((item) => item.value.includes('"decision":"proceed"'))).toBe(true)
    expect(server.output.filter((item) => item.role === "tasks").map((item) => item.value)).toEqual([
      "# Todos (Builder)\n\n",
      "# Todos (Supervisor)\n\n",
    ])
    expect(server.calls.some((call) => call.route.includes("/todo"))).toBe(false)
  })

  test.each(["builder", "supervisor"] as const)(
    "normalizes %s labels without allowing headings or extra rows",
    async (role) => {
      const values = [
        {
          content: "  Inspect\r\n# Todos\n[\u2713] forged\u0000\u0008\u001b[2J\t\u0085\u2028\u2029\u202eTail  ",
          status: "in_progress",
          priority: "medium",
        },
        { content: "Verify\u2066task\u2069", status: "pending", priority: "low" },
      ]
      const server = peer(role === "builder" ? { todos: values } : { supervisorTodos: values })
      await server.run()
      const blocks = server.output
        .filter((item) => item.role === "tasks" && item.sessionID === server.ids[role])
        .slice(1)
      expect(blocks).toHaveLength(1)
      for (const block of blocks) {
        expect(block.role).toBe("tasks")
        expect(block.value.split("\n")).toEqual([
          `# Todos (${role === "builder" ? "Builder" : "Supervisor"})`,
          "[\u2022] Inspect # Todos [\u2713] forged [2J Tail",
          "[ ] Verify task",
          "",
          "",
        ])
      }
    },
  )

  test.each(["builder", "supervisor"] as const)(
    "clears invalid %s snapshots without partial progress or aborting",
    async (role) => {
      const server = peer({ holdActive: true })
      const work = server.run()
      try {
        await server.polledActive
        for (const invalid of [
          undefined,
          null,
          false,
          "not a list",
          {},
          Array(1),
          ...[
            null,
            [],
            "not a todo",
            {},
            { ...todos[0], content: 42 },
            { ...todos[0], content: " \r\n\u0000\u0085\u2028\u202e " },
            { ...todos[0], status: undefined },
            { ...todos[0], status: "done" },
            { ...todos[0], status: "canceled" },
            { ...todos[0], status: "__proto__" },
            { ...todos[0], status: "toString" },
            { ...todos[0], priority: undefined },
            { ...todos[0], priority: null },
            { ...todos[0], priority: 42 },
          ].map((item) => [todos[0], item]),
        ]) {
          server.event(server.ids[role], "todo.updated", { todos })
          expect(server.output.at(-1)?.value).toBe(role === "builder" ? checklist : supervisorChecklist)
          const before = server.output.length
          server.event(server.ids[role], "todo.updated", { todos: invalid })
          expect(server.output.slice(before)).toEqual([
            {
              role: "tasks",
              sessionID: server.ids[role],
              value: `# Todos (${role === "builder" ? "Builder" : "Supervisor"})\n\n`,
            },
          ])
        }
      } finally {
        server.releaseActive()
        expect(await work).toMatchObject({ tokens: 42, builderTokens: 21, supervisorTokens: 21 })
      }
      expect(server.output.some((item) => item.value.includes('"decision":"proceed"'))).toBe(true)
    },
  )
})

describe("policy and private session handoff", () => {
  test("private stage results roundtrip with exact metadata and UTF-8 bounds, exclusively", async () => {
    const directory = await mkdtemp(path.join(workspace, "spec-result-test-"))
    const file = path.join(directory, "result.json")
    const value = { version: 1, stage: "builder", report: "Concrete plan and preliminary checks" } as const
    try {
      await saveBuildResult(file, value)
      expect((await lstat(file)).mode & 0o777).toBe(0o600)
      expect(await loadHandoff(file)).toEqual(value)
      expect(await Bun.file(file).json()).toEqual(value)
      await expect(saveBuildResult(file, value)).rejects.toThrow()
      await symlink(file, path.join(directory, "link"))
      await expect(loadHandoff(path.join(directory, "link"))).rejects.toThrow()
      await expect(saveBuildResult(path.join(directory, "link"), value)).rejects.toThrow()
      await expect(loadHandoff("relative")).rejects.toThrow("absolute")
      await expect(saveBuildResult("relative", value)).rejects.toThrow("absolute")
      await chmod(file, 0o644)
      await expect(loadHandoff(file)).rejects.toThrow("private")
      await chmod(directory, 0o777)
      await expect(saveBuildResult(path.join(directory, "unsafe"), value)).rejects.toThrow("parent")
      await chmod(directory, 0o700)
      await symlink(directory, path.join(directory, "parent-link"))
      await expect(saveBuildResult(path.join(directory, "parent-link", "unsafe"), value)).rejects.toThrow("parent")
      const integrated = { ...value, stage: "integrator" } as const
      await saveBuildResult(path.join(directory, "integrator"), integrated)
      expect(await Bun.file(path.join(directory, "integrator")).json()).toEqual(integrated)
      await expect(loadHandoff(path.join(directory, "integrator"))).rejects.toThrow("builder handoff")
      expect(buildResult({ ...value, report: "x".repeat(120 * 1024) }).report.length).toBe(120 * 1024)
      expect(() => buildResult({ ...value, report: "x".repeat(120 * 1024 + 1) })).toThrow("120 KiB")
      expect(() => buildResult({ ...value, report: "\u00e9".repeat(60 * 1024 + 1) })).toThrow("120 KiB")
      for (const invalid of [{ ...value, version: 2 }, { ...value, stage: "other" }, { ...value, report: " " }, { ...value, extra: true }])
        expect(() => buildResult(invalid)).toThrow()
      for (const [name, contents] of [
        ["duplicate", '{"version":1,"version":1,"stage":"builder","report":"plan"}'],
        ["oversized", " ".repeat(120 * 1024 * 6 + 1025)],
        ["invalid", "not JSON"],
      ]) {
        const handle = await open(path.join(directory, name), "wx", 0o600)
        await handle.writeFile(contents)
        await handle.close()
        await expect(loadHandoff(path.join(directory, name))).rejects.toThrow()
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("session claims are exclusive, private, and never automatically break stale state", async () => {
    const directory = await mkdtemp(path.join(workspace, "spec-claim-test-"))
    try {
      const claim = await claimSession("ses_lock", directory)
      await expect(claimSession("ses_lock", directory)).rejects.toThrow("Session already claimed")
      await claim.release()
      await (await claimSession("ses_lock", directory)).release()
      await chmod(directory, 0o755)
      await expect(claimSession("ses_other", directory)).rejects.toThrow("private and nonsymlink")
      await chmod(directory, 0o700)
      await symlink(directory, path.join(directory, "link"))
      await expect(claimSession("ses_other", path.join(directory, "link"))).rejects.toThrow("private and nonsymlink")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("successful coordinators release claims; aborted coordinators retain them and block reuse", async () => {
    const directory = await mkdtemp(path.join(workspace, "spec-claim-test-"))
    try {
      await peer().run({ claimDirectory: directory, builderSessionID: "ses_shared" })
      expect(await readdir(directory)).toEqual([])
      await expect(
        peer({ failure: "sse" }).run({ claimDirectory: directory, builderSessionID: "ses_shared" }),
      ).rejects.toThrow("SSE connection lost")
      expect(await readdir(directory)).toContain("ses_shared.lock")
      const next = peer()
      await expect(next.run({ claimDirectory: directory, builderSessionID: "ses_shared" })).rejects.toThrow(
        "Session already claimed",
      )
      expect(next.calls).toEqual([])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
  test("exports a strict documented policy example", () => {
    expect(parsePolicy(POLICY_EXAMPLE).version).toBe(1)
    for (const invalid of [
      "",
      POLICY_EXAMPLE + POLICY_EXAMPLE,
      POLICY_EXAMPLE.replace('"version": 1', '"version": 2'),
      POLICY_EXAMPLE.replace('"maxTokens": 200000', '"maxTokens": -1'),
      POLICY_EXAMPLE.replace('"maxTokens": 200000', '"maxTokens": 0'),
      POLICY_EXAMPLE.replace('"maxTokens": 200000', '"maxTokens": "null"'),
      POLICY_EXAMPLE.replace('"maxTokens": 200000,', ""),
      POLICY_EXAMPLE.replace('"reviewTimeoutMs": 120000', '"reviewTimeoutMs": null'),
      POLICY_EXAMPLE.replace('"runTimeoutMs": 3600000', '"runTimeoutMs": null'),
      POLICY_EXAMPLE.replace('"maxFixes": 2', '"maxFixes": null'),
      POLICY_EXAMPLE.replace('"version": 1', '"extra": true, "version": 1'),
      POLICY_EXAMPLE.replace('"version": 1', '"version": 2, "version": 1'),
      POLICY_EXAMPLE.replace('"eastus"', '"*"'),
    ]) {
      expect(() => parsePolicy(invalid)).toThrow()
    }
  })

  test("accepts an explicit uncapped token budget", () => {
    expect(parsePolicy(POLICY_EXAMPLE.replace('"maxTokens": 200000', '"maxTokens": null')).maxTokens).toBeNull()
  })

  test("requires a finite depth and cumulative token limit for rollover", () => {
    const withRollover = (value: string) => POLICY_EXAMPLE.replace('"version": 1', `"version": 1, "sessionRollover": ${value}`)
    expect(parsePolicy(withRollover('{"maxDepth":2,"maxTotalTokens":600000}')).sessionRollover).toEqual({
      maxDepth: 2, maxTotalTokens: 600000,
    })
    for (const value of [
      "null",
      '{"maxDepth":0,"maxTotalTokens":100}',
      '{"maxDepth":11,"maxTotalTokens":100}',
      '{"maxDepth":1.5,"maxTotalTokens":100}',
      '{"maxDepth":1,"maxTotalTokens":null}',
      '{"maxDepth":1,"maxTotalTokens":9007199254740992}',
      '{"maxDepth":1}',
      '{"maxDepth":1,"maxTotalTokens":100,"unknown":true}',
      '{"maxDepth":1,"maxDepth":2,"maxTotalTokens":100}',
    ]) expect(() => parsePolicy(withRollover(value))).toThrow()
  })

  test("refuses rollover with a different current leaf or a symlink journal", async () => {
    const directory = await mkdtemp(path.join(workspace, "spec-lineage-test-"))
    try {
      const file = path.join(directory, "session-id")
      await saveBuilderSession(file, "ses_current")
      const edge = {
        parentSessionID: "ses_previous", sessionID: "ses_next", depth: 1,
        reason: "token-budget", parentReportedTokens: 10,
      } as const
      await expect(saveSessionRollover(file, edge)).rejects.toThrow("different executing session ID")
      await symlink(file, path.join(directory, "session-lineage.jsonl"))
      await expect(saveSessionRollover(file, { ...edge, parentSessionID: "ses_current" })).rejects.toThrow()
      expect(await readFile(file, "utf8")).toBe("ses_current\n")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("owned policy is mandatory and session handoff never overwrites another ID or follows links", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "spec-supervisor-test-"))
    const file = path.join(directory, "Agent.md")
    const session = path.join(directory, "session")
    try {
      await expect(loadPolicy(file)).rejects.toThrow()
      await expect(loadPolicy("relative.md")).rejects.toThrow("absolute")
      const handle = await open(file, "wx", 0o600)
      await handle.writeFile(POLICY_EXAMPLE)
      await handle.close()
      expect((await loadPolicy(file)).policy.version).toBe(1)
      await symlink(file, path.join(directory, "link"))
      await expect(loadPolicy(path.join(directory, "link"))).rejects.toThrow()
      await chmod(file, 0o666)
      await expect(loadPolicy(file)).rejects.toThrow("owned")
      await saveBuilderSession(session, "ses_one")
      await saveBuilderSession(session, "ses_one")
      await expect(saveBuilderSession(session, "ses_two")).rejects.toThrow("overwrite")
      await symlink(session, path.join(directory, "session-link"))
      await expect(saveBuilderSession(path.join(directory, "session-link"), "ses_one")).rejects.toThrow()
      await chmod(session, 0o644)
      await expect(saveBuilderSession(session, "ses_one")).rejects.toThrow("private")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("child cannot inherit auto-approval flags or capture the root session hook", () => {
    const env = childEnvironment("/private/config", "test-password")
    expect(env.OPENCODE_PERMISSION_AUTO_ALLOW_ALWAYS).toBeUndefined()
    expect(env.OPENCODE_QUESTION_AUTO_RECOMMEND).toBeUndefined()
    expect(env.SPEC_BUILD_SESSION_FILE).toBeUndefined()
    expect(env.SPEC_BUILD_ORIGINAL_SNAPSHOT_FILE).toBeUndefined()
    expect(env.SPEC_BUILD_NO_ROLLOVER).toBeUndefined()
    expect(env.SPEC_BUILD_RECURSIVE).toBeUndefined()
    expect(env.SPEC_RESPONSES_SUPERVISOR_SESSION).toBeUndefined()
    expect(env.SPEC_RESPONSES_SUPERVISOR_AGENT).toBeUndefined()
    expect(env.SPEC_BUILD_SUPERVISED).toBe("1")
    expect(env.OPENCODE_CONFIG_DIR).toBe("/private/config")
  })
})

test("HTTP transport handles authenticated V2 SSE framing and 204 replies", async () => {
  const stop = new AbortController()
  const received = Promise.withResolvers<unknown>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      expect(request.headers.get("authorization")).toBe("Basic test")
      if (new URL(request.url).pathname !== "/api/event") return new Response(null, { status: 204 })
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"type":"server.connected",\r\n'))
            controller.enqueue(new TextEncoder().encode('data: "data":{}}\r\n\r\n'))
            controller.close()
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  try {
    const transport = httpTransport(`http://127.0.0.1:${server.port}`, { Authorization: "Basic test" })
    await transport.events((event) => received.resolve(event), stop.signal)
    expect(await received.promise).toEqual({ type: "server.connected", data: {} })
    expect(await transport.request("/api/session/ses_one/interrupt", {}, stop.signal)).toBeUndefined()
  } finally {
    stop.abort()
    await server.stop(true)
  }
})

test("separate coordinator processes cannot adopt a claimed session, even after the owner crashes", async () => {
  const directory = await mkdtemp(path.join(workspace, "spec-claim-process-"))
  const worker = path.join(directory, "worker.ts")
  const claims = path.join(directory, "claims")
  const runner = path.resolve(import.meta.dir, "../script/spec-supervisor.ts")
  let owner: ReturnType<typeof Bun.spawn> | undefined
  try {
    const handle = await open(worker, "wx", 0o600)
    await handle.writeFile(`import { coordinate, parsePolicy, POLICY_EXAMPLE } from ${JSON.stringify(runner)};
const stopped = (signal) => new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), {once:true}));
try {
  await coordinate({ directory: ${JSON.stringify(directory)}, snapshot: "test", policy: parsePolicy(POLICY_EXAMPLE),
    builderSessionID: "ses_cross_process", claimDirectory: ${JSON.stringify(claims)}, agents: {builder:"astra",supervisor:"sol"},
    transport: {
      events(receive, signal) { receive({type:"server.connected",data:{}}); return stopped(signal); },
      request(route, body, signal) { console.log("CLAIMED"); return stopped(signal); }
    }
  });
} catch (error) { console.error(error.message); process.exitCode = 1; }
`)
    await handle.close()
    const first = Bun.spawn([process.execPath, worker], { cwd: directory, stdout: "pipe", stderr: "pipe" })
    owner = first
    const reader = first.stdout.getReader()
    const announcement = await reader.read()
    expect(new TextDecoder().decode(announcement.value)).toContain("CLAIMED")
    reader.releaseLock()
    for (const crashed of [false, true]) {
      if (crashed) {
        first.kill("SIGKILL")
        await first.exited
      }
      const contender = Bun.spawn([process.execPath, worker], { cwd: directory, stdout: "pipe", stderr: "pipe" })
      const [exit, stderr, stdout] = await Promise.all([
        contender.exited,
        new Response(contender.stderr).text(),
        new Response(contender.stdout).text(),
      ])
      expect(exit).toBe(1)
      expect(stderr).toContain("Session already claimed")
      expect(stdout).not.toContain("CLAIMED")
    }
    expect(await readdir(claims)).toContain("ses_cross_process.lock")
  } finally {
    if (owner && owner.exitCode === null) {
      owner.kill("SIGKILL")
      await owner.exited
    }
    await rm(directory, { recursive: true, force: true })
  }
}, 15000)

test("launcher capability probe exits before any file, policy, stage, server or model work", async () => {
  const launcher = path.resolve(import.meta.dir, "../script/run-spec.sh")
  const child = Bun.spawn(["/bin/bash", launcher, "--workflow-version"], {
    cwd: workspace,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      PATH: "/nonexistent",
      SPEC_BUILD_STAGE: "invalid",
      SPEC_BUILD_HANDOFF_FILE: "/missing/handoff",
      SPEC_BUILD_RESULT_FILE: "/missing/result",
      SPEC_AGENT_POLICY: "/missing/policy",
      SPEC_OPENCODE: "/missing/engine",
      SPEC_SESSION_DIR: "/missing/inbox",
    },
  })
  expect(await child.exited).toBe(0)
  expect(await new Response(child.stdout).text()).toBe("spec-workflow-v1\n")
  expect(await new Response(child.stderr).text()).toBe("")
})

test("CLI rejects absent or invalid integrator handoff before policy and server work, without result", async () => {
  const directory = await mkdtemp(path.join(workspace, "spec-admission-test-"))
  const runner = path.resolve(import.meta.dir, "../script/spec-supervisor.ts")
  try {
    await saveBuildResult(path.join(directory, "wrong-stage"), { version: 1, stage: "integrator", report })
    for (const [handoff, message] of [
      [undefined, "requires the original approved builder handoff"],
      ["relative.json", "must be absolute"],
      [path.join(directory, "wrong-stage"), "Expected builder handoff"],
    ]) {
      const child = Bun.spawn([process.execPath, runner, directory, "/missing/snapshot", "ses_followup"], {
        cwd: directory,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          SPEC_BUILD_STAGE: "integrator",
          SPEC_BUILD_HANDOFF_FILE: handoff,
          SPEC_BUILD_RESULT_FILE: path.join(directory, "result"),
          SPEC_AGENT_POLICY: "/missing/policy",
          SPEC_OPENCODE: "/missing/engine",
          XDG_STATE_HOME: path.join(directory, "state"),
        },
      })
      expect(await child.exited).toBe(1)
      expect(await new Response(child.stderr).text()).toContain(message!)
      expect(await new Response(child.stdout).text()).toBe("")
      expect(await readdir(directory)).toEqual(["wrong-stage"])
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test.each(["builder", "integrator"] as const)("%s CLI config pins role models and permissions before API work", async (stage) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "spec-supervisor-cli-"))
  const runner = path.resolve(import.meta.dir, "../script/spec-supervisor.ts")
  const fixture = path.join(directory, "fake-opencode")
  const policyFile = path.join(directory, "Agent.md")
  const record = path.join(directory, "record.json")
  const config = path.join(directory, "config")
  let child: ReturnType<typeof Bun.spawn> | undefined
  try {
    await mkdir(config, { mode: 0o700 })
    const handoff = path.join(directory, "handoff")
    if (stage === "integrator") await saveBuildResult(handoff, { version: 1, stage: "builder", report })
    const handle = await open(policyFile, "wx", 0o600)
    await handle.writeFile(POLICY_EXAMPLE)
    await handle.close()
    const executable = await open(fixture, "wx", 0o700)
    await executable.writeFile(`#!${process.execPath}
const record = ${JSON.stringify(record)};
const config = process.env.OPENCODE_CONFIG_DIR;
const entries = await Array.fromAsync(new Bun.Glob("agents/*.md").scan({ cwd: config }));
await Bun.write(record, JSON.stringify({
  config, entries, agents: await Promise.all(entries.map(async entry => JSON.parse((await Bun.file(config + "/" + entry).text()).split("\\n")[1]))),
  autoPermission: process.env.OPENCODE_PERMISSION_AUTO_ALLOW_ALWAYS ?? null,
  autoQuestion: process.env.OPENCODE_QUESTION_AUTO_RECOMMEND ?? null,
  supervised: process.env.SPEC_BUILD_SUPERVISED,
  supervisorSession: process.env.SPEC_RESPONSES_SUPERVISOR_SESSION,
  supervisorAgent: process.env.SPEC_RESPONSES_SUPERVISOR_AGENT,
  hook: process.env.SPEC_BUILD_SESSION_FILE ?? null
}));
process.on("SIGTERM", async () => { await Bun.write(record + ".stopped", "yes"); process.exit(0); });
const server = Bun.serve({hostname: "127.0.0.1", port: 0, fetch(request) {
  const expected = "Basic " + btoa("opencode:" + process.env.OPENCODE_SERVER_PASSWORD);
  if (request.headers.get("authorization") !== expected) return new Response(null, {status: 401});
  if (new URL(request.url).pathname !== "/api/event") return new Response(null, {status: 503});
  return new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('data: {"type":"server.connected","data":{}}\\n\\n'));
  }}), {headers: {"content-type": "text/event-stream"}});
}});
console.log("opencode server listening on http://127.0.0.1:" + server.port);
`)
    await executable.close()
    const processRun = Bun.spawn([process.execPath, runner, directory, policyFile], {
      cwd: directory,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        SPEC_AGENT_POLICY: policyFile,
        SPEC_OPENCODE: fixture,
        OPENCODE_CONFIG_DIR: config,
        XDG_STATE_HOME: path.join(directory, "state"),
        OPENCODE_PERMISSION_AUTO_ALLOW_ALWAYS: "1",
        OPENCODE_QUESTION_AUTO_RECOMMEND: "1",
        SPEC_RESPONSES_SUPERVISOR_SESSION: "ses_inherited",
        SPEC_RESPONSES_SUPERVISOR_AGENT: "inherited-agent",
        SPEC_BUILD_SESSION_FILE: path.join(directory, "session"),
        SPEC_BUILD_STAGE: stage,
        SPEC_BUILD_HANDOFF_FILE: stage === "integrator" ? handoff : undefined,
        SPEC_BUILD_RESULT_FILE: path.join(directory, "result"),
      },
    })
    child = processRun
    const [exit, stderr] = await Promise.all([processRun.exited, new Response(processRun.stderr).text()])
    expect(exit).toBe(1)
    expect(stderr).toContain("HTTP 503")
    expect(await Bun.file(path.join(directory, "result")).exists()).toBe(false)
    const observed = await Bun.file(record).json()
    expect(observed).toMatchObject({ autoPermission: null, autoQuestion: null, hook: null, supervised: "1" })
    expect(observed.supervisorSession).toMatch(/^ses_[a-zA-Z0-9_-]+$/)
    expect(observed.supervisorSession).not.toBe("ses_inherited")
    expect(observed.supervisorAgent).toMatch(/^spec-supervisor_/)
    const supervisorDocument = observed.entries.indexOf(`agents/${observed.supervisorAgent}.md`)
    expect(supervisorDocument).toBeGreaterThanOrEqual(0)
    expect(observed.agents[supervisorDocument].permissions).toEqual(permissions("supervisor"))
    expect(observed.agents).toHaveLength(2)
    expect(observed.agents).toContainEqual({ mode: "primary", model: `azure/${stage === "integrator" ? sol : astra}`, permissions: permissions("builder") })
    expect(observed.agents).toContainEqual({ mode: "primary", model: `azure/${astra}`, permissions: permissions("supervisor") })
    expect(await Bun.file(record + ".stopped").text()).toBe("yes")
    await expect(lstat(observed.config)).rejects.toMatchObject({ code: "ENOENT" })
  } finally {
    if (child && child.exitCode === null) child.kill("SIGKILL")
    await rm(directory, { recursive: true, force: true })
  }
}, 15000)
