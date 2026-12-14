import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { RecoveryNotice } from "./recovery-notice"
import type { Output } from "./tabs"

const deadlineLog = '[runner ses_deadlinefixture] "Integrator outcome=aborted reportedTokens=174922 usage=unresolved error=Run deadline exceeded"\n'
const deadlineOutput: Output = { id: "fixture", name: "deadline.md", stage: "integrator", output: deadlineLog, status: "failed (exit status: 1)", recoverable: false, truncated: false }

describe("runner deadline diagnostics", () => {
  it("explains the reported policy deadline without claiming a broken SSH pipe or token cap", () => {
    const html = renderToStaticMarkup(<RecoveryNotice output={deadlineOutput} />)
    expect(html).toContain("Integrator runner reports an execution-deadline abort")
    expect(html).toContain("runTimeoutMs")
    expect(html).toContain("not an SSH broken-pipe diagnosis")
    expect(html).toContain("not a token-limit error")
    expect(html).toContain("retained session claims")
    expect(html).not.toContain("3600000") // The UI cannot know this run's loaded host policy.
    expect(deadlineOutput.status).toBe("failed (exit status: 1)")
  })

  it("also explains Builder deadline aborts", () => {
    const html = renderToStaticMarkup(<RecoveryNotice output={{ ...deadlineOutput, stage: "builder", output: deadlineLog.replace("Integrator", "Builder") }} />)
    expect(html).toContain("Builder runner reports an execution-deadline abort")
  })

  it("does not resolve a running harness from log text", () => {
    const output = { ...deadlineOutput, status: "running", recoverable: true }
    expect(renderToStaticMarkup(<RecoveryNotice output={output} />)).toContain("Remote completion is still unconfirmed")
    expect(output.status).toBe("running")
    expect(output.recoverable).toBe(true)
  })

  it("retains SSH diagnostics when transport recovery and runner execution both failed", () => {
    const html = renderToStaticMarkup(<RecoveryNotice output={{ ...deadlineOutput, status: "unavailable (SSH log recovery exited with status 255)", recoverable: true }} />)
    expect(html).toContain("execution-deadline abort")
    expect(html).toContain("SSH connectivity, authentication, and host-key verification")
  })

  it.each([
    deadlineLog.replace("Integrator", "Supervisor advisory"),
    deadlineLog.replace("Run deadline exceeded", "Token budget exceeded"),
    deadlineLog.replace('"\n', ""),
    `The spec mentioned ${deadlineLog}`,
    `\`\`\`text\n${deadlineLog}\`\`\`\n`,
    `~~~text\n${deadlineLog}~~~\n`,
  ])("does not invent a runner deadline from unrelated or quoted output: %s", output => {
    expect(renderToStaticMarkup(<RecoveryNotice output={{ ...deadlineOutput, output }} />)).not.toContain("Runner deadline diagnostic")
  })

  it("does not override confirmed success or diagnose the wrong stage", () => {
    expect(renderToStaticMarkup(<RecoveryNotice output={{ ...deadlineOutput, status: "completed" }} />)).toBe("")
    expect(renderToStaticMarkup(<RecoveryNotice output={{ ...deadlineOutput, stage: "builder" }} />)).toBe("")
  })

  it("recognizes ANSI-colored runner output with CRLF", () => {
    const html = renderToStaticMarkup(<RecoveryNotice output={{ ...deadlineOutput, output: `\x1b[31m${deadlineLog.trimEnd()}\x1b[0m\r\n` }} />)
    expect(html).toContain("execution-deadline abort")
  })
})

describe("runner rollover diagnostics", () => {
  const output = {
    ...deadlineOutput,
    stage: "builder" as const,
    output: '[runner ses_fixture] "Builder outcome=aborted reportedTokens=663568 usage=unresolved error=Session rollover depth limit reached (2; token-budget)"\n',
  }
  it("explains the executing stage's limit without treating it as a cycle limit", () => {
    const html = renderToStaticMarkup(<RecoveryNotice output={output} />)
    expect(html).toContain("Runner rollover diagnostic")
    expect(html).toContain("2 successors (per-session token budget)")
    expect(html).toContain("separate from the number of Performance cycles")
    expect(html).not.toContain("Runner deadline diagnostic")
  })
  it("does not attribute a copied legacy error on the advisory line to the Builder", () => {
    const log = output.output.replace("Builder outcome=aborted", "Supervisor advisory outcome=advised")
    expect(renderToStaticMarkup(<RecoveryNotice output={{ ...output, output: log }} />)).toBe("")
  })
})

describe("Integrator failure guidance", () => {
  const failed: Output = { ...deadlineOutput, output: '[runner ses_fixture] "Integrator outcome=aborted reportedTokens=6859 usage=unresolved error=Integrator (azure/gpt-6.2-sol) failed: {\\"type\\":\\"unknown\\",\\"message\\":\\"private provider detail\\"}"\n' }
  it("uses confirmed status without repeating or classifying the provider payload", () => {
    const html = renderToStaticMarkup(<RecoveryNotice output={failed} />)
    expect(html).toContain("The Integrator failed. Exit status 1 does not identify the cause.")
    expect(html).toContain("whether a model request failed")
    expect(html).not.toContain("private provider detail")
    expect(html).toBe(renderToStaticMarkup(<RecoveryNotice output={{ ...failed, output: "" }} />))
  })

  it("summarizes a recognized final error without copying request data or trusting earlier log lines", () => {
    const log = '[spec-supervisor] Integrator (azure/gpt-6.2-sol) failed: {"type":"unknown","message":"context_length_exceeded: private prompt"}'
    const notice = (output: string) => renderToStaticMarkup(<RecoveryNotice output={{ ...failed, output }} />)
    expect(notice(log)).toContain("Reduce the request context")
    expect(notice(log)).not.toContain("private prompt")
    expect(notice(`${log}\nAnother error`)).not.toContain("Reduce the request context")
  })

  it.each<Partial<Output>>([
    { stage: "builder" }, { stage: null }, { status: "completed" }, { status: "running" },
    { status: "failed (exit status: 255)" }, { recoverable: true }, { transportUnavailable: true },
    { output: deadlineLog },
  ])("does not add model-request guidance for %j", change => {
    expect(renderToStaticMarkup(<RecoveryNotice output={{ ...failed, ...change }} />)).not.toContain("Integrator failure guidance")
  })
})

describe("nohup exit-255 diagnostics", () => {
  it.each([
    "failed (exit status: 255)",
    "detached (SSH exit status: 255; remote completion unconfirmed)",
    "unavailable (SSH log recovery exited with status 255; connection refused)",
  ])("does not mistake unresolved %s for a confirmed build failure", (status) => {
    const output = { status, recoverable: true }
    const html = renderToStaticMarkup(<RecoveryNotice output={output} />)
    expect(html).toContain("remote completion is still unconfirmed")
    expect(html).toContain("SSH connectivity, authentication, and host-key verification")
    expect(html).toContain("Do not rerun the build")
    expect(output.recoverable).toBe(true)
  })

  it("preserves authoritative remote exit 255 as a real failure", () => {
    const html = renderToStaticMarkup(<RecoveryNotice output={{ status: "failed (exit status: 255)", recoverable: false }} />)
    expect(html).toContain("confirmed run failure, not a failed log download")
    expect(html).not.toContain("completion is still unconfirmed")
  })

  it.each(["running", "completed", "cancelled", "failed (exit status: 7)", "unknown (remote status unavailable)", "unavailable (connection timed out)"])("does not invent an exit-255 diagnosis for %s", (status) => {
    for (const recoverable of [true, false]) expect(renderToStaticMarkup(<RecoveryNotice output={{ status, recoverable }} />)).toBe("")
  })

  it("does not undo known completion when a subsequent log download fails", () => {
    expect(renderToStaticMarkup(<RecoveryNotice output={{ status: "unavailable (SSH log recovery exited with status 255)", recoverable: false }} />)).toBe("")
  })
})
