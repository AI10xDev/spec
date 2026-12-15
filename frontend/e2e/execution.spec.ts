import "./retirement-guard"
import { test, expect } from "@playwright/test"
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

let server: ChildProcess
let directory: string
let workspace: string
let url: string

test.beforeAll(async () => {
  directory = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "spec-execution-e2e-"))
  workspace = path.join(directory, "workspace")
  await mkdir(workspace, { mode: 0o700 })
  const remoteWorkspace = path.join(directory, "remote-project")
  await mkdir(remoteWorkspace, { mode: 0o700 })
  const executable = path.join(directory, "runner.cjs")
  await writeFile(executable, `#!${process.execPath}
const fs = require("node:fs")
if (process.argv.length === 3 && process.argv[2] === "--workflow-version") {
  process.stdout.write("spec-workflow-v1\\n")
  process.exit(0)
}
if (process.cwd() !== ${JSON.stringify(remoteWorkspace)}) process.exit(91)
if (process.argv.length !== 3 || process.env.SPEC_BUILD_AUTO !== "1" || process.env.SPEC_BUILD_FOREGROUND !== "1") process.exit(90)
if (process.env.SPEC_BUILD_SUPERVISED !== "1" || process.env.OPENCODE_PERMISSION_AUTO_ALLOW_ALWAYS !== "0" || process.env.OPENCODE_QUESTION_AUTO_RECOMMEND !== "0") process.exit(92)
if ("SPEC_SESSION_DIR" in process.env || "KIBI_SPEC_SESSION" in process.env) process.exit(93)
const content = fs.readFileSync(process.argv[2], "utf8")
const stage = process.env.SPEC_BUILD_STAGE
if (stage !== "builder" && stage !== "integrator") process.exit(95)
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT)
const instructions = fs.readFileSync(config.instructions.at(-1), "utf8")
if (!instructions.includes("Apply the stage scope above only to pending requirements; retain completed requirements as context.") || !instructions.includes("Stage scope for this invocation: " + stage + ".")) process.exit(94)
if (stage === "integrator" && content.startsWith("ROLLOVER-")) {
  fs.appendFileSync(${JSON.stringify(path.join(directory, "launches"))}, "launch\\n")
  const fixture = require("node:child_process").spawn("bun", [${JSON.stringify(path.resolve("../session/test/fixtures/rollover-workflow.ts"))}, process.argv[2], content.startsWith("ROLLOVER-STALL") ? "stall" : "resume"], { stdio: "inherit" })
  fixture.on("error", () => process.exit(1))
  fixture.on("exit", code => process.exit(code ?? 1))
  return
}
const runDirectory = require("node:path").dirname(process.env.SPEC_BUILD_RESULT_FILE)
fs.writeFileSync(runDirectory + "/received", content)
fs.writeFileSync(runDirectory + "/received-session", process.env.SPEC_BUILD_SESSION_ID ?? "")
if (stage === "integrator") fs.copyFileSync(process.env.SPEC_BUILD_HANDOFF_FILE, runDirectory + "/received-handoff")
if (!process.env.SPEC_BUILD_SESSION_ID) fs.writeFileSync(process.env.SPEC_BUILD_SESSION_FILE, "ses_" + require("node:crypto").randomUUID().replaceAll("-", "") + "\\n")
let assessmentReport = ""
if (stage === "builder" && content.startsWith("ADAPTIVE\\n")) {
  const assessment = JSON.parse(instructions.split("SPEC_HANDOFF_ASSESSMENT_V1\\n")[1].split("\\n")[0])
  Object.assign(assessment, { risk: "low", scope: ["Local greeting component inspected"], acceptance: ["Greeting visible"], checks_planned: ["Render test"], checks_observed: ["Inspected existing greeting test"], side_effects: [], reversible: true, validation_available: true, human_review_required: false })
  assessmentReport = "\\nSPEC_HANDOFF_ASSESSMENT_V1\\n" + JSON.stringify(assessment) + "\\nEND_SPEC_HANDOFF_ASSESSMENT_V1"
}
process.on("exit", (code) => {
  if (code === 0) fs.writeFileSync(process.env.SPEC_BUILD_RESULT_FILE, JSON.stringify({
    version: 1,
    stage,
    report: stage === "builder" ? "Builder plan: implement the saved requirement and verify it with a smoke test.\\n" + content + assessmentReport : "Integrator result: exercised the approved snapshot and handoff through the local SSH fixture.\\n" + content,
  }))
})
fs.appendFileSync(${JSON.stringify(path.join(directory, "launches"))}, "launch\\n")
{
  process.stdout.write("fixture stdout: " + content + "\\n")
  process.stderr.write("fixture stderr: " + content + "\\n")
  if (content.startsWith("DETACH\\n") || content.startsWith("BROWSER\\n")) {
    const browser = content.startsWith("BROWSER\\n")
    const finish = browser ? ${JSON.stringify(path.join(directory, "finish-browser"))} : ${JSON.stringify(path.join(directory, "finish-detached"))}
    setInterval(() => {
      if (!fs.existsSync(finish)) return
      process.stdout.write(browser ? "finished after browser close\\n" : "finished after server shutdown\\n")
      process.exit(0)
    }, 50)
    setTimeout(() => process.exit(2), 15_000)
  } else if (content.startsWith("DEADLINE\\n") && stage === "integrator") {
    process.stdout.write('[runner ses_deadlinefixture] "Integrator outcome=aborted reportedTokens=174922 usage=unresolved error=Run deadline exceeded"\\n')
    process.exitCode = 1
  } else if (content.startsWith("STREAM-") && stage === "integrator") {
    // Replay the runner's settled step text and terminal summary, not provider SSE or engine tool events.
    const session = fs.readFileSync(process.env.SPEC_BUILD_SESSION_FILE, "utf8").trim()
    const handoff = JSON.parse(fs.readFileSync(process.env.SPEC_BUILD_HANDOFF_FILE, "utf8"))
    process.stdout.write("\\n[Integrator " + session + "]\\nRead completed: " + handoff.stage + " handoff.\\n")
    // Messages after normalization of {error:{code,message}} and a detail-free error event, respectively.
    const contextLimit = content.startsWith("STREAM-CONTEXT\\n")
    const message = contextLimit ? "context_length_exceeded: Prompt too long" : content.startsWith("STREAM-AZURE\\n") ? "rate_limit_exceeded: Try later" : "OpenAI Responses stream error"
    const failure = "Integrator (azure/gpt-6.2-sol) failed: " + JSON.stringify({ type: "unknown", message })
    process.stdout.write("\\n[runner " + session + "] " + JSON.stringify("Integrator outcome=aborted reportedTokens=128 usage=unresolved error=" + failure) + "\\n")
    const summary = "[spec-supervisor] " + failure
    process.stderr.write(contextLimit ? "\\x1b[31m" + summary + "\\x1b[0m\\r\\n" : summary + "\\n")
    process.exitCode = 1
  } else if (content.startsWith("PROGRESS\\n") && ${JSON.stringify(process.env.SPEC_E2E_PROGRESS_PRODUCER ?? "")}) {
    const child = require("node:child_process").spawn("bun", [${JSON.stringify(process.env.SPEC_E2E_PROGRESS_PRODUCER ?? "")}, ${JSON.stringify(path.join(directory, "progress-phase"))}], { stdio: ["ignore", "pipe", "inherit"] })
    let previous = ""
    require("node:readline").createInterface({ input: child.stdout }).on("line", (line) => {
      const snapshot = JSON.parse(line)
      if (!snapshot.output.startsWith(previous)) throw new Error("Progress producer must emit cumulative coordinator output")
      process.stdout.write(snapshot.output.slice(previous.length).replaceAll("Todos (Integrator)", "Todos (Builder)"))
      previous = snapshot.output
    })
    child.on("error", () => process.exit(1))
    child.on("exit", (code) => process.exit(code ?? 1))
  } else if (content.startsWith("PROGRESS\\n")) {
    let previous = "0"
    process.stdout.write("# Todos (Builder)\\n\\n# Todos (Supervisor)\\n\\n")
    setInterval(() => {
      const phase = fs.readFileSync(${JSON.stringify(path.join(directory, "progress-phase"))}, "utf8")
      if (phase === previous) return
      previous = phase
      if (phase === "3") {
        process.stdout.write("# Todos (Supervisor)\\n[\\u2713] Review plan\\n[\\u2713] Review integration\\n\\n")
        process.exit(0)
      }
      const rows = phase === "1" ? ["[\\u2713] Implement", "[\\u2022] Verify", "[ ] Document"] : ["[\\u2713] Implement", "[\\u2713] Verify", "[\\u2713] Document"]
      process.stdout.write("\\x1b[0m# \\x1b[0mTodos (Builder)\\n" + rows.join("\\n") + "\\n\\n# Todos (Supervisor)\\n[\\u2713] Review plan\\n[ ] Review integration\\n\\n")
    }, 50)
    setTimeout(() => process.exit(2), 60_000)
  } else if (content.startsWith("WAIT\\n")) {
    let tick = 0
    setInterval(() => process.stdout.write("fixture progress " + ++tick + ": " + content + "\\n"), 100)
    setTimeout(() => process.exit(2), 60_000)
  } else {
    process.exitCode = content.startsWith("FAIL\\n") ? 7 : 0
  }
}
`)
  await chmod(executable, 0o700)
  const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'"
  const ssh = path.join(directory, "ssh-fixture")
  await writeFile(ssh, `#!/bin/bash
export HOME=${quote(directory)}
# Opt-in transport fault for the idle/reconnect test only. The actual detached
# supervisor still runs; kill only its SSH attachment and report OpenSSH's 255.
if [[ -f "$HOME/probe-transport" && \${!#} == *'# SSH attachment:'* ]]; then
  /bin/bash -c "\${!#}" <&0 &
  attachment=$!
  while kill -0 "$attachment" 2>/dev/null; do
    if [[ -f "$HOME/probe-disconnect" ]]; then
      kill -TERM "$attachment" 2>/dev/null || true
      wait "$attachment" || true
      printf 'client_loop: send disconnect: Broken pipe\\n' >&2
      : > "$HOME/probe-disconnected"
      exit 255
    fi
    sleep 0.05
  done
  wait "$attachment"
  exit $?
fi
exec /bin/bash -c "\${!#}"
`)
  await chmod(ssh, 0o700)
  await writeFile(path.join(directory, ".bash_aliases"), `export SPEC_WORKFLOW_RUNNER=${quote(executable)}
unset OPENCODE_PERMISSION_AUTO_ALLOW_ALWAYS
export SPEC_BUILD_FOREGROUND=0 SPEC_BUILD_AUTO=0 OPENCODE_QUESTION_AUTO_RECOMMEND=0
export SPEC_SESSION_DIR=/unused/session KIBI_SPEC_SESSION=1
`)
  await startServer()
})

async function startServer(execution = true) {
  server = spawn(path.resolve("../backend/target/debug/spec"), [], {
    cwd: path.resolve("../backend"),
    env: {
      ...process.env,
      HOME: directory,
      SPEC_WORKSPACE: workspace,
      SPEC_PORT: url ? new URL(url).port : "0",
      SPEC_UI_DIR: process.env.SPEC_E2E_UI_DIR ?? path.resolve("dist"),
      SPEC_COMMAND: undefined,
      SPEC_SSH_TARGET: execution ? "fixture@host" : undefined,
      SPEC_SSH_WORKSPACE: execution ? path.join(directory, "remote-project") : undefined,
      SPEC_SSH_BINARY: execution ? path.join(directory, "ssh-fixture") : undefined,
      SPEC_SSH_KEY: undefined,
      AZURE_OPENAI_ENDPOINT: undefined,
      SPEC_AI_ENV_FILE: "/dev/null",
      SPEC_OPENCODE_SESSION_ID: undefined,
      OPENCODE_SESSION_ID: undefined,
      SPEC_SETTINGS_FILE: undefined,
      AZURE_OPENAI_API_KEY: undefined,
      DEPLOYMENT_NAME: undefined,
      AZURE_OPENAI_API_VERSION: undefined,
      OPENAI_API_KEY: undefined,
      OPENAI_REALTIME_MODEL: undefined,
      SPEC_AZURE_REALTIME_ENV_FILE: undefined,
      AZURE_OPENAI_REALTIME_ENDPOINT: undefined,
      AZURE_OPENAI_REALTIME_API_KEY: undefined,
      AZURE_OPENAI_REALTIME_DEPLOYMENT: undefined,
    },
    stdio: ["ignore", "pipe", "ignore"],
  })
  url = await new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Rust server did not start")), 10_000)
    let output = ""
    server.stdout!.on("data", (chunk: Buffer) => {
      output += chunk.toString()
      const match = output.match(/Spec: (http:\/\/127\.0\.0\.1:\d+\/#token=[a-f0-9]+)/)
      if (!match) return
      clearTimeout(timeout)
      resolve(match[1])
    })
    server.once("error", (error) => { clearTimeout(timeout); reject(error) })
    server.once("exit", (code) => { clearTimeout(timeout); reject(new Error(`Server exited ${code}`)) })
  })
}

test.afterAll(async () => {
  try {
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => server.kill("SIGKILL"), 10_000)
        server.once("exit", () => { clearTimeout(timeout); resolve() })
        server.kill("SIGTERM")
      })
    }
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true })
  }
})

test("main workspace recovers progress and logs after offline idle and an SSH broken pipe", async ({ page }) => {
  await writeFile(path.join(directory, "probe-transport"), "")
  await writeFile(path.join(directory, "progress-phase"), "0")
  const launchesBefore = await readFile(path.join(directory, "launches"), "utf8").catch(() => "")
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  const writes: string[] = []
  page.on("request", request => {
    if (request.url().includes("/api/") && request.method() !== "GET") writes.push(new URL(request.url()).pathname)
  })
  try {
    await page.goto(url)
    await page.getByRole("textbox", { name: "New filename" }).fill("idle-ssh.md")
    await page.getByRole("button", { name: "Create file" }).click()
    const editor = page.getByRole("textbox", { name: "Edit idle-ssh.md", exact: true })
    const content = "PROGRESS\nKeep running while the browser and SSH attachment disconnect."
    await editor.fill(content)
    await page.getByLabel("Implementation handoff", { exact: true }).selectOption("manual")
    page.once("dialog", dialog => dialog.accept())
    await page.getByRole("button", { name: "Save & run" }).click()
    await expect(page.getByLabel("Run output")).toContainText("fixture stdout")
    const before = writes.length
    await page.getByRole("textbox", { name: "Feedback to build session" }).fill("Unsent feedback survives reconnect")
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true })
      document.dispatchEvent(new Event("visibilitychange"))
    })
    await page.context().setOffline(true)
    await writeFile(path.join(directory, "probe-disconnect"), "")
    await expect.poll(() => readFile(path.join(directory, "probe-disconnected"), "utf8").then(() => true).catch(() => false)).toBe(true)
    // The supervisor must continue writing while neither browser nor original
    // SSH attachment can deliver output.
    await writeFile(path.join(directory, "progress-phase"), "1")
    const runs = path.join(directory, "remote-project", ".spec-runs")
    await expect.poll(async () => {
      const logs = await Promise.all((await readdir(runs)).filter(name => name.startsWith("run-")).map(name =>
        readFile(path.join(runs, name, "idle-ssh.md.out"), "utf8").catch(() => "")))
      return logs.some(log => log.includes("Verify"))
    }).toBe(true)
    await page.context().setOffline(false)
    await page.evaluate(() => {
      delete (document as unknown as { hidden?: boolean }).hidden
      document.dispatchEvent(new Event("visibilitychange"))
      window.dispatchEvent(new Event("focus"))
    })
    const progress = page.getByRole("region", { name: "Build progress for idle-ssh.md", exact: true }).getByRole("progressbar")
    await expect(progress).toHaveAttribute("aria-valuenow", "33")
    await expect(page.getByLabel("Run output")).toContainText("Verify")
    await expect(page.getByRole("textbox", { name: "Feedback to build session" })).toHaveValue("Unsent feedback survives reconnect")
    await expect(editor).toHaveValue(content)
    await writeFile(path.join(directory, "progress-phase"), "3")
    await expect(page.getByRole("region", { name: "Output and logs pane" }).locator(".badge")).toHaveText("Builder / completed", { timeout: 10_000 })
    expect(writes.slice(before)).toEqual([])
    const launches = await readFile(path.join(directory, "launches"), "utf8")
    expect(launches).toBe(launchesBefore + "launch\n")
    expect(errors).toEqual([])
  } finally {
    await page.context().setOffline(false)
    await writeFile(path.join(directory, "progress-phase"), "3")
    for (const name of ["probe-transport", "probe-disconnect", "probe-disconnected"]) await rm(path.join(directory, name), { force: true })
  }
})

test("rainbow completion follows live task reports and resets across runs and tabs", async ({ page }, testInfo) => {
  const pageErrors: string[] = []
  page.on("pageerror", error => pageErrors.push(error.message))
  await writeFile(path.join(directory, "progress-phase"), "0")
  await page.goto(url)
  await page.getByRole("textbox", { name: "New filename" }).fill("progress.md")
  await page.getByRole("button", { name: "Create file" }).click()
  const editor = page.getByRole("textbox", { name: "Edit progress.md", exact: true })
  await editor.fill("PROGRESS\nReport task completion.")
  const run = page.getByRole("button", { name: "Save & run" })
  page.once("dialog", (dialog) => dialog.accept())
  await run.click()
  const section = page.getByRole("region", { name: "Build progress for progress.md", exact: true })
  const bar = section.getByRole("progressbar")
  await expect(bar).toBeVisible()
  await expect(bar).not.toHaveAttribute("aria-valuenow")
  await expect(bar).toHaveClass(/indeterminate/)
  await page.emulateMedia({ reducedMotion: "reduce" })
  await expect(bar.locator("div")).toHaveCSS("animation-name", "none")
  await expect(page.getByLabel("Run output")).toContainText("fixture stdout")

  await writeFile(path.join(directory, "progress-phase"), "1")
  await expect(bar).toHaveAttribute("aria-valuenow", "33")
  await expect(section).toContainText("1 of 3 tasks reported complete")
  await expect(section.getByRole("group", { name: "Builder checklist", exact: true })).toContainText("1 of 3 complete")
  const supervisor = section.getByRole("group", { name: "Supervisor checklist", exact: true })
  await expect(supervisor).toContainText("1 of 2 complete")
  await expect(supervisor).toContainText("Advisory review only; never affects execution progress.")
  await expect(supervisor.getByRole("checkbox", { name: "Review plan: Completed", exact: true })).toBeChecked()
  await expect(supervisor.getByRole("checkbox", { name: "Review integration: Pending", exact: true })).not.toBeChecked()
  await expect(section.getByRole("checkbox", { name: "Implement: Completed", exact: true })).toBeChecked()
  await expect(section.getByRole("checkbox", { name: "Verify: In progress", exact: true })).not.toBeChecked()
  await expect(section.getByRole("checkbox", { name: "Document: Pending", exact: true })).not.toBeChecked()
  expect(await bar.locator("div").evaluate((element) => getComputedStyle(element).backgroundImage)).toContain("linear-gradient")
  await page.screenshot({ path: testInfo.outputPath("builder-progress-33-desktop.png"), fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  await editor.fill("Unsaved edits do not change measured progress.")
  await expect(bar).toHaveAttribute("aria-valuenow", "33")

  await page.getByRole("textbox", { name: "New filename" }).fill("other-progress.md")
  await page.getByRole("button", { name: "Create file" }).click()
  await expect(page.getByRole("progressbar")).toHaveCount(0)
  await page.getByRole("navigation", { name: "Editor tabs" }).getByRole("button", { name: /^progress\.md/ }).click()
  await expect(bar).toHaveAttribute("aria-valuenow", "33")

  await writeFile(path.join(directory, "progress-phase"), "2")
  await expect(bar).toHaveAttribute("aria-valuenow", "100")
  await expect(section).toContainText("3 of 3 tasks reported complete")
  await expect(section.getByRole("checkbox", { checked: true })).toHaveCount(4)
  await expect(supervisor.getByRole("checkbox", { name: "Review integration: Pending", exact: true })).not.toBeChecked()
  await expect(section).toContainText("Builder in progress")
  await writeFile(path.join(directory, "progress-phase"), "3")
  await expect(section).toContainText("Builder run completed")
  await expect(bar).toHaveAttribute("aria-valuenow", "100")
  await expect(section.getByRole("checkbox", { checked: true })).toHaveCount(5)
  await expect(run).toBeEnabled()
  await page.screenshot({ path: testInfo.outputPath("build-progress-100-mobile.png"), fullPage: true })

  await writeFile(path.join(directory, "progress-phase"), "0")
  await editor.fill("PROGRESS\nA fresh session.")
  page.once("dialog", (dialog) => dialog.accept())
  await run.click()
  await expect(bar).not.toHaveAttribute("aria-valuenow")
  await expect(section).toContainText("Waiting for reported task counts")
  await expect(section.getByRole("checkbox")).toHaveCount(0)
  await page.getByRole("button", { name: "Stop run" }).click()
  await expect(section).toContainText("Builder cancelled")
  await expect(bar).not.toHaveClass(/indeterminate/)
  await expect(bar).not.toHaveAttribute("aria-valuenow")
  expect(pageErrors).toEqual([])
})

test("enabled execution: confirmation, saved snapshot, per-file polling, completion and cancellation", async ({ page }) => {
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.message))
  await page.goto(url)
  const run = page.getByRole("button", { name: "Save & run" })
  const pane = page.getByRole("region", { name: "Output and logs pane" })
  const output = page.getByLabel("Run output")
  const tabs = page.getByRole("navigation", { name: "Editor tabs" })
  const snapshot = "WAIT\nSaved first snapshot."
  const edited = "Later buffer edits must not reach the running process."
  const second = "COMPLETE\nOnly the second file's output."

  await page.getByRole("textbox", { name: "New filename" }).fill("snapshot.md")
  await page.getByRole("button", { name: "Create file" }).click()
  const editor = page.getByRole("textbox", { name: "Edit snapshot.md" })
  await editor.fill(snapshot)
  await expect(run).toBeEnabled()
  await page.getByLabel("Implementation handoff", { exact: true }).selectOption("manual")
  const confirmation = page.waitForEvent("dialog")
  page.once("dialog", (dialog) => dialog.dismiss())
  await run.click()
  expect((await confirmation).type()).toBe("confirm")
  expect((await confirmation).message()).toContain("incur provider costs")
  expect((await confirmation).message()).toContain("Tools are automatically approved once per correlated request, with no persistent grants.")
  expect((await confirmation).message()).toContain("SPEC_BUILD_AUTO=1 is not authorization.")
  expect((await confirmation).message()).toContain("Runtime questions require user input.")
  expect((await confirmation).message()).not.toContain("recommended answers")
  await expect(pane.getByText("Idle", { exact: true })).toBeVisible()
  await expect(editor).toHaveValue(snapshot)
  await expect(run).toBeEnabled()
  await expect(readFile(path.join(workspace, "snapshot.md"), "utf8")).rejects.toMatchObject({ code: "ENOENT" })

  const started = page.waitForResponse((response) => response.url().endsWith("/api/runs") && response.request().method() === "POST")
  page.once("dialog", (dialog) => dialog.accept())
  await run.click()
  const response = await started
  expect(response.ok()).toBe(true)
  const { id } = await response.json() as { id: string }
  await expect(page.getByRole("status")).toHaveText("Saved snapshot.md")
  await expect(pane.getByText("Builder / running", { exact: true })).toBeVisible()
  await expect(output).toContainText(`fixture stdout: ${snapshot}`)
  await expect(output).toContainText(`fixture stderr: ${snapshot}`)
  await expect(run).toBeEnabled()
  await expect(run).toHaveAttribute("title", /queue snapshot until successful finalization/)
  await expect(page.getByRole("button", { name: "Stop run" })).toBeVisible()
  await editor.fill(edited)
  expect(await readFile(path.join(workspace, "snapshot.md"), "utf8")).toBe(snapshot)

  await page.getByRole("textbox", { name: "New filename" }).fill("completed.md")
  await page.getByRole("button", { name: "Create file" }).click()
  await expect(pane.getByText("Idle", { exact: true })).toBeVisible()
  await expect(output).not.toContainText(snapshot)
  await expect(page.getByRole("button", { name: "Stop run" })).toBeHidden()
  await page.getByRole("textbox", { name: "Edit completed.md" }).fill(second)
  await expect(run).toBeEnabled()
  page.once("dialog", (dialog) => dialog.accept())
  await run.click()
  await expect(pane.getByText("Builder / completed", { exact: true })).toBeVisible()
  await expect(output).toContainText(`fixture stdout: ${second}`)
  await expect(output).toContainText(`fixture stderr: ${second}`)
  await expect(output).not.toContainText(snapshot)
  await expect(run).toBeEnabled()
  await expect(page.getByRole("button", { name: "Stop run" })).toBeHidden()
  const completedOutput = await output.textContent()

  // A fresh GET after switching back proves polling resumes for the still-running file.
  const resumed = page.waitForResponse((response) => response.url().endsWith(`/api/runs/${id}`) && response.request().method() === "GET")
  await tabs.getByRole("button", { name: /^snapshot\.md/ }).click()
  expect((await resumed).ok()).toBe(true)
  await expect(pane.getByText("Builder / running", { exact: true })).toBeVisible()
  await expect(output).toContainText(`fixture stdout: ${snapshot}`)
  await expect(output).toContainText(/fixture progress \d+: WAIT/)
  await expect(output).not.toContainText(edited)
  await expect(output).not.toContainText(second)
  await expect(editor).toHaveValue(edited)
  await expect(run).toBeEnabled()
  await page.getByRole("button", { name: "Stop run" }).click()
  await expect(pane.getByText("Builder / cancelled", { exact: true })).toBeVisible()
  await expect(page.getByRole("button", { name: "Stop run" })).toBeHidden()
  await expect(run).toBeEnabled()
  await tabs.getByRole("button", { name: "completed.md", exact: true }).click()
  await expect(pane.getByText("Builder / completed", { exact: true })).toBeVisible()
  await expect(output).toHaveText(completedOutput!)
  expect(pageErrors).toEqual([])
})

test("validated builder approval starts a fresh integrator and continuation retains its session and handoff", async ({ page, context }) => {
  // Exercise the real Rust API and local SSH transport without response mocks.
  await context.unroute("**/api/performance")
  await context.unroute("**/api/performance/runs")
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  await page.goto(url)
  await page.getByRole("textbox", { name: "New filename" }).fill("approval.md")
  await page.getByRole("button", { name: "Create file" }).click()
  const snapshot = "COMPLETE\nAdd a greeting and verify its rendered text."
  await page.getByRole("textbox", { name: "Edit approval.md", exact: true }).fill(snapshot)
  await page.getByLabel("Implementation handoff", { exact: true }).selectOption("manual")
  const started = page.waitForResponse(response => response.url().endsWith("/api/runs") && response.request().method() === "POST")
  page.once("dialog", dialog => dialog.accept())
  await page.getByRole("button", { name: "Save & run" }).click()
  const builderResponse = await started
  expect(builderResponse.ok()).toBe(true)
  const builder = await builderResponse.json() as { id: string }
  const builderDirectory = path.join(directory, "remote-project", ".spec-runs", `run-${builder.id}`)
  const builderReport = page.getByRole("region", { name: "Builder report", exact: true })
  const plan = `Builder plan: implement the saved requirement and verify it with a smoke test.\n${snapshot}`
  await expect(builderReport.locator("pre")).toHaveText(plan)
  await expect(page.getByLabel("Run output", { exact: true })).not.toContainText(plan)
  const approve = page.getByRole("button", { name: "Approve & implement", exact: true })
  await expect(approve).toBeEnabled()
  expect(await readFile(path.join(builderDirectory, "stage"), "utf8")).toBe("builder\n")
  expect(await readFile(path.join(builderDirectory, "received-session"), "utf8")).toBe("")
  const builderSession = await readFile(path.join(builderDirectory, "session-id"), "utf8")
  expect(builderSession).toMatch(/^ses_[A-Za-z0-9]+\n$/)
  expect(JSON.parse(await readFile(path.join(builderDirectory, "result.json"), "utf8"))).toEqual({ version: 1, stage: "builder", report: plan })

  const launches = await readFile(path.join(directory, "launches"), "utf8")
  page.once("dialog", dialog => dialog.dismiss())
  await approve.click()
  await expect(approve).toBeEnabled()
  await expect(builderReport.locator("pre")).toHaveText(plan)
  expect(await readFile(path.join(directory, "launches"), "utf8")).toBe(launches)

  const approved = page.waitForResponse(response => response.url().endsWith(`/api/runs/${builder.id}/approve`) && response.request().method() === "POST")
  page.once("dialog", dialog => dialog.accept())
  await approve.click()
  const approval = await approved
  expect(approval.ok()).toBe(true)
  expect(approval.request().postDataJSON()).toEqual({})
  const integrator = await approval.json() as { id: string }
  expect(integrator.id).not.toBe(builder.id)
  const integratorDirectory = path.join(directory, "remote-project", ".spec-runs", `run-${integrator.id}`)
  const report = page.getByRole("region", { name: "Integrator report", exact: true })
  const result = `Integrator result: exercised the approved snapshot and handoff through the local SSH fixture.\n${snapshot}`
  await expect(report.locator("pre")).toHaveText(result)
  await expect(page.getByRole("region", { name: "Output and logs pane" }).getByText("Integrator / completed", { exact: true })).toBeVisible()
  await expect(builderReport).toBeHidden()
  await expect(approve).toBeHidden()
  expect(await readFile(path.join(integratorDirectory, "stage"), "utf8")).toBe("integrator\n")
  expect(await readFile(path.join(integratorDirectory, "received"), "utf8")).toBe(snapshot)
  expect(await readFile(path.join(integratorDirectory, "received-session"), "utf8")).toBe("")
  const integratorSession = await readFile(path.join(integratorDirectory, "session-id"), "utf8")
  expect(integratorSession).toMatch(/^ses_[A-Za-z0-9]+\n$/)
  expect(integratorSession).not.toBe(builderSession)
  const handoff = await readFile(path.join(integratorDirectory, "received-handoff"), "utf8")
  expect(JSON.parse(handoff)).toEqual({ version: 1, stage: "builder", report: plan })
  expect(JSON.parse(await readFile(path.join(integratorDirectory, "result.json"), "utf8"))).toEqual({ version: 1, stage: "integrator", report: result })

  const feedback = "Also verify the greeting on mobile."
  await page.getByLabel("Feedback to build session").fill(feedback)
  const continued = page.waitForResponse(response => response.url().endsWith(`/api/runs/${integrator.id}/continue`) && response.request().method() === "POST")
  await page.getByRole("button", { name: "Send & continue", exact: true }).click()
  const continuation = await continued
  expect(continuation.ok()).toBe(true)
  expect(continuation.request().postDataJSON()).toEqual({ message: feedback })
  const followup = await continuation.json() as { id: string }
  expect(followup.id).not.toBe(integrator.id)
  await expect(report.locator("pre")).toHaveText(`Integrator result: exercised the approved snapshot and handoff through the local SSH fixture.\n${feedback}`)
  const followupDirectory = path.join(directory, "remote-project", ".spec-runs", `run-${followup.id}`)
  expect(await readFile(path.join(followupDirectory, "stage"), "utf8")).toBe("integrator\n")
  expect(await readFile(path.join(followupDirectory, "received"), "utf8")).toBe(feedback)
  expect(await readFile(path.join(followupDirectory, "received-session"), "utf8")).toBe(integratorSession.trim())
  expect(await readFile(path.join(followupDirectory, "session-id"), "utf8")).toBe(integratorSession)
  expect(await readFile(path.join(followupDirectory, "received-handoff"), "utf8")).toBe(handoff)
  expect(await readFile(path.join(workspace, "approval.md"), "utf8")).toBe(snapshot)
  expect(await readFile(path.join(directory, "launches"), "utf8")).toBe(`${launches}launch\nlaunch\n`)
  expect(errors).toEqual([])
})

test("runner deadline abort remains a failed Integrator after reload, not an SSH reconnect or launch", async ({ page }) => {
  const launchesBefore = await readFile(path.join(directory, "launches"), "utf8").catch(() => "")
  await page.goto(url)
  await page.getByRole("textbox", { name: "New filename" }).fill("deadline.md")
  await page.getByRole("button", { name: "Create file" }).click()
  await page.getByRole("textbox", { name: "Edit deadline.md", exact: true }).fill("DEADLINE\nExercise runner deadline diagnostics without a provider call.")
  await page.getByLabel("Implementation handoff", { exact: true }).selectOption("manual")
  page.once("dialog", dialog => dialog.accept())
  await page.getByRole("button", { name: "Save & run" }).click()
  const approve = page.getByRole("button", { name: "Approve & implement", exact: true })
  await expect(approve).toBeEnabled()
  page.once("dialog", dialog => dialog.accept())
  await approve.click()
  const pane = page.getByRole("region", { name: "Output and logs pane" })
  await expect(pane.locator(".badge")).toHaveText("Integrator / failed (exit status: 1)")
  await expect(page.getByLabel("Runner deadline diagnostic")).toContainText("runTimeoutMs")
  await expect(page.getByLabel("Run output")).toContainText("Run deadline exceeded")
  await expect(page.getByRole("button", { name: "Use recommended & continue", exact: true })).toBeDisabled()
  const writes: string[] = []
  page.on("request", request => {
    if (request.url().includes("/api/") && request.method() !== "GET") writes.push(new URL(request.url()).pathname)
  })
  await page.reload()
  await expect(page.getByLabel("Runner deadline diagnostic")).toContainText("Integrator runner reports an execution-deadline abort")
  await page.getByRole("button", { name: "Load nohup output", exact: true }).click()
  await expect(pane.locator(".badge")).toHaveText("Integrator / failed (exit status: 1)")
  await expect(page.getByLabel("Runner deadline diagnostic")).toContainText("not a token-limit error")
  expect(await readFile(path.join(directory, "launches"), "utf8")).toBe(launchesBefore + "launch\nlaunch\n")
  expect(writes).toEqual([])
})

test("Output & logs keeps Integrator progress through rollover and shows the advisory finished independently", async ({ page }) => {
  test.setTimeout(65000)
  const name = "rollover-resume.md"
  const launches = path.join(directory, "launches")
  const before = await readFile(launches, "utf8").catch(() => "")
  await page.goto(url)
  await page.getByRole("textbox", { name: "New filename" }).fill(name)
  await page.getByRole("button", { name: "Create file" }).click()
  await page.getByRole("textbox", { name: `Edit ${name}`, exact: true }).fill("Apply one small change and verify it.")
  await page.getByLabel("Implementation handoff", { exact: true }).selectOption("manual")
  page.once("dialog", dialog => dialog.accept())
  await page.getByRole("button", { name: "Save & run" }).click()
  const approve = page.getByRole("button", { name: "Approve & implement", exact: true })
  await expect(approve).toBeEnabled()
  page.once("dialog", dialog => dialog.accept())
  await approve.click()
  const report = page.getByRole("region", { name: "Integrator report", exact: true })
  await expect(report).toBeVisible()
  await page.getByLabel("Feedback to build session").fill("ROLLOVER-RESUME\nVerify only the remaining requirement.")
  const continued = page.waitForResponse(response => response.url().endsWith("/continue") && response.request().method() === "POST")
  await page.getByRole("button", { name: "Send & continue", exact: true }).click()
  const response = await continued
  expect(response.ok()).toBe(true)
  const { id } = await response.json()
  const pane = page.getByRole("region", { name: "Output and logs pane" })
  try {
    await expect(pane.getByLabel("Session rollover activity")).toContainText("replacement 1 of 10", { timeout: 12000 })
    await expect(pane.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50")
    await expect(pane.getByRole("group", { name: "Supervisor checklist" })).toContainText("Advisory finished")
    await expect(pane.locator(".badge")).toHaveText("Integrator / running")
    await expect(report).toBeHidden()
  } finally {
    await writeFile(path.join(directory, "finish-rollover"), "")
  }
  await expect(report).toContainText("Verified the remaining requirement in the same Integrator run.")
  await expect(pane.locator(".badge")).toHaveText("Integrator / completed")
  await expect(pane.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100")
  const lineage = await readFile(path.join(directory, "remote-project", ".spec-runs", `run-${id}`, "session-lineage.jsonl"), "utf8")
  expect(lineage.trim().split("\n")).toHaveLength(1)
  expect(await readFile(launches, "utf8")).toBe(before + "launch\nlaunch\nlaunch\n")
})

test("Output & logs reports a stuck Integrator without automatically starting another run", async ({ page }) => {
  test.setTimeout(50000)
  const name = "rollover-stall.md"
  const launches = path.join(directory, "launches")
  const before = await readFile(launches, "utf8").catch(() => "")
  await page.goto(url)
  await page.getByRole("textbox", { name: "New filename" }).fill(name)
  await page.getByRole("button", { name: "Create file" }).click()
  await page.getByRole("textbox", { name: `Edit ${name}`, exact: true }).fill("ROLLOVER-STALL\nVerify one pending requirement.")
  await page.getByLabel("Implementation handoff", { exact: true }).selectOption("manual")
  page.once("dialog", dialog => dialog.accept())
  await page.getByRole("button", { name: "Save & run" }).click()
  const approve = page.getByRole("button", { name: "Approve & implement", exact: true })
  await expect(approve).toBeEnabled()
  const approved = page.waitForResponse(response => response.url().endsWith("/approve") && response.request().method() === "POST")
  page.once("dialog", dialog => dialog.accept())
  await approve.click()
  const response = await approved
  expect(response.ok()).toBe(true)
  const { id } = await response.json()
  const pane = page.getByRole("region", { name: "Output and logs pane" })
  await expect(pane.getByLabel("Runner rollover diagnostic")).toContainText("two replacements reported no further checklist progress", { timeout: 12000 })
  await expect(pane.locator(".badge")).toHaveText("Integrator / failed (exit status: 1)")
  await expect(page.getByRole("region", { name: "Integrator report", exact: true })).toBeHidden()
  await expect(page.getByRole("button", { name: "Use recommended & continue", exact: true })).toBeDisabled()
  await expect(pane.getByRole("group", { name: "Supervisor checklist" })).toContainText("Advisory finished")
  const runDirectory = path.join(directory, "remote-project", ".spec-runs", `run-${id}`)
  const lineage = await readFile(path.join(runDirectory, "session-lineage.jsonl"), "utf8")
  expect(lineage.trim().split("\n")).toHaveLength(2)
  await expect(readFile(path.join(runDirectory, "result.json"))).rejects.toMatchObject({ code: "ENOENT" })
  await page.reload()
  await expect(pane.getByLabel("Runner rollover diagnostic")).toBeVisible()
  expect(await readFile(launches, "utf8")).toBe(before + "launch\nlaunch\n")
})

for (const [scenario, reason, expectedHint] of [
  ["azure", "rate_limit_exceeded: Try later", "rate_limit_exceeded"],
  ["empty", "OpenAI Responses stream error", "without a provider error code"],
  ["context", "context_length_exceeded: Prompt too long", "Reduce the request context"],
]) {
  test(`approved Integrator stream failure after a read: ${scenario} runner output survives recovery without retry`, async ({ page }) => {
    const name = `stream-${scenario}.md`
    await page.goto(url)
    await page.getByRole("textbox", { name: "New filename" }).fill(name)
    await page.getByRole("button", { name: "Create file" }).click()
    await page.getByRole("textbox", { name: `Edit ${name}`, exact: true }).fill(`STREAM-${scenario.toUpperCase()}\nRead the approved handoff.`)
    await page.getByLabel("Implementation handoff", { exact: true }).selectOption("manual")
    page.once("dialog", dialog => dialog.accept())
    await page.getByRole("button", { name: "Save & run" }).click()
    const approve = page.getByRole("button", { name: "Approve & implement", exact: true })
    await expect(approve).toBeEnabled()
    const launches = path.join(directory, "launches")
    const beforeApproval = await readFile(launches, "utf8")
    const writes: string[] = []
    page.on("request", request => {
      const pathname = new URL(request.url()).pathname
      if (pathname.startsWith("/api/runs") && request.method() !== "GET") writes.push(pathname)
    })
    page.once("dialog", dialog => dialog.accept())
    await approve.click()
    const badge = page.getByRole("region", { name: "Output and logs pane" }).locator(".badge")
    const output = page.getByLabel("Run output", { exact: true })
    const supervisorError = `[spec-supervisor] Integrator (azure/gpt-6.2-sol) failed: ${JSON.stringify({ type: "unknown", message: reason })}`
    const guidance = page.getByRole("region", { name: "Integrator failure guidance" })
    await expect(badge).toHaveText("Integrator / failed (exit status: 1)")
    await expect(output).toBeVisible()
    await expect(output).toContainText(/Read completed: builder handoff\.[\s\S]*Integrator outcome=aborted/)
    await expect(output).toContainText(supervisorError)
    await expect(guidance).toContainText(expectedHint)
    await expect(approve).toBeHidden()

    await page.reload()
    await page.getByRole("button", { name: "Load nohup output", exact: true }).click()
    await expect(page.getByRole("status")).toHaveText(`Loaded ${name}.out`)
    await expect(badge).toHaveText("Integrator / failed (exit status: 1)")
    await expect(output).toContainText(supervisorError)
    await expect(guidance).toContainText(expectedHint)
    await expect(approve).toBeHidden()
    // Leave the live worker and browser time for a scheduling tick after terminal recovery.
    await page.waitForTimeout(2300)
    expect(writes).toEqual([expect.stringMatching(/^\/api\/runs\/[^/]+\/approve$/)])
    expect(await readFile(launches, "utf8")).toBe(beforeApproval + "launch\n")
    if (scenario === "context") {
      const revision = "Check one greeting."
      await page.getByRole("textbox", { name: `Edit ${name}`, exact: true }).fill(revision)
      await page.getByLabel("Implementation handoff", { exact: true }).selectOption("manual")
      page.once("dialog", dialog => dialog.accept())
      await page.getByRole("button", { name: "Save & run" }).click()
      await expect(page.getByRole("region", { name: "Builder report", exact: true })).toContainText(revision)
      await expect(approve).toBeEnabled()
      page.once("dialog", dialog => dialog.accept())
      await approve.click()
      await expect(badge).toHaveText("Integrator / completed")
      await expect(page.getByRole("region", { name: "Integrator report", exact: true })).toContainText(revision)
      await expect(guidance).toBeHidden()
      expect(writes).toEqual([expect.stringMatching(/\/approve$/), "/api/runs", expect.stringMatching(/\/approve$/)])
      expect(writes[2]).not.toBe(writes[0])
      expect(await readFile(launches, "utf8")).toBe(beforeApproval + "launch\nlaunch\nlaunch\n")
    }
  })
}

test("adaptive browser run reaches a fresh Integrator through the real server worker without approve requests", async ({ page }) => {
  const writes: string[] = []
  const dialogs: string[] = []
  page.on("request", request => { if (request.method() === "POST") writes.push(new URL(request.url()).pathname) })
  page.on("dialog", async dialog => { dialogs.push(dialog.message()); await dialog.dismiss() })
  await page.goto(url)
  await page.getByRole("textbox", { name: "New filename" }).fill("adaptive.md")
  await page.getByRole("button", { name: "Create file" }).click()
  const snapshot = "ADAPTIVE\nMake the existing greeting visible and cover its rendered text."
  await page.getByRole("textbox", { name: "Edit adaptive.md", exact: true }).fill(snapshot)
  const before = await readFile(path.join(directory, "launches"), "utf8").catch(() => "")
  const started = page.waitForResponse(response => response.url().endsWith("/api/runs") && response.request().method() === "POST")
  await page.getByRole("button", { name: "Save & run" }).click()
  const parent = await (await started).json() as { id: string }
  await expect(page.getByRole("region", { name: "Integrator report", exact: true })).toContainText(snapshot, { timeout: 15000 })
  await expect(page.getByLabel("Implementation handoff status")).toContainText("This is the linked Integrator")
  await expect(page.getByLabel("Implementation handoff status")).not.toContainText("reserved durably")
  const ticket = JSON.parse(await readFile(path.join(workspace, ".spec-output", `handoff-${parent.id}`), "utf8"))
  expect(ticket.authorization).toBe("adaptive")
  const childDir = path.join(directory, "remote-project", ".spec-runs", `run-${ticket.child_id}`)
  const parentDir = path.join(directory, "remote-project", ".spec-runs", `run-${parent.id}`)
  expect(await readFile(path.join(childDir, "received"), "utf8")).toBe(snapshot)
  expect(await readFile(path.join(childDir, "received-session"), "utf8")).toBe("")
  expect(await readFile(path.join(childDir, "session-id"), "utf8")).not.toBe(await readFile(path.join(parentDir, "session-id"), "utf8"))
  expect(await readFile(path.join(childDir, "received-handoff"), "utf8")).toBe(await readFile(path.join(parentDir, "result.json"), "utf8"))
  await page.waitForTimeout(2300)
  expect(await readFile(path.join(directory, "launches"), "utf8")).toBe(before + "launch\nlaunch\n")
  expect(writes).toEqual(["/api/runs"])
  expect(dialogs).toEqual([])
  await expect(page.getByRole("textbox", { name: "Edit adaptive.md", exact: true })).toHaveValue(snapshot)
})

test("enabled execution: empty specs are rejected and nonzero exits show failure", async ({ page }) => {
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.message))
  await page.goto(url)
  const run = page.getByRole("button", { name: "Save & run" })
  const pane = page.getByRole("region", { name: "Output and logs pane" })
  const output = page.getByLabel("Run output")
  await page.getByRole("textbox", { name: "New filename" }).fill("failure.md")
  await page.getByRole("button", { name: "Create file" }).click()
  const editor = page.getByRole("textbox", { name: "Edit failure.md" })
  await editor.fill(" \n\t ")
  const rejected = page.waitForResponse((response) => response.url().endsWith("/api/runs") && response.request().method() === "POST")
  page.once("dialog", (dialog) => dialog.accept())
  await run.click()
  expect((await rejected).status()).toBe(400)
  await expect(page.getByRole("alert")).toContainText("Cannot run an empty spec")
  await expect(pane.getByText("Idle", { exact: true })).toBeVisible()
  await expect(output).not.toContainText("[started]")
  await expect(page.getByRole("button", { name: "Stop run" })).toBeHidden()
  await expect(run).toBeEnabled()

  const failed = "FAIL\nIntentional fixture failure."
  await editor.fill(failed)
  page.once("dialog", (dialog) => dialog.accept())
  await run.click()
  await expect(page.getByRole("alert")).toBeHidden()
  await expect(pane.getByText("Builder / failed (exit status: 7)", { exact: true })).toBeVisible()
  await expect(output).toContainText(`fixture stdout: ${failed}`)
  await expect(output).toContainText(`fixture stderr: ${failed}`)
  await expect(page.getByRole("button", { name: "Stop run" })).toBeHidden()
  await expect(run).toBeEnabled()
  expect(pageErrors).toEqual([])
})

test("slash-marked lines reach the build unchanged with completion instructions", async ({ page }) => {
  await page.goto(url)
  await page.getByRole("textbox", { name: "New filename" }).fill("markers.md")
  await page.getByRole("button", { name: "Create file" }).click()
  const editor = page.getByRole("textbox", { name: "Edit markers.md" })
  const content = "Already implemented\nStill pending\n## Heading\nUse C#\n```text\n# code\n```"
  await editor.fill(content)
  await editor.press("Control+Home")
  await editor.press("/")
  const snapshot = `# ${content}`
  await expect(editor).toHaveValue(snapshot)
  page.once("dialog", (dialog) => dialog.accept())
  await page.getByRole("button", { name: "Save & run" }).click()
  await expect(page.getByRole("region", { name: "Output and logs pane" }).getByText("Builder / completed", { exact: true })).toBeVisible()
  await expect(page.getByLabel("Run output")).toContainText(`fixture stdout: ${snapshot}`)
  expect(await readFile(path.join(workspace, "markers.md"), "utf8")).toBe(snapshot)
})

test("output recovery failures leave editing available and stale recovery cannot replace a new run", async ({ page }) => {
  await page.goto(url)
  await page.getByRole("textbox", { name: "New filename" }).fill("recovery-error.md")
  await page.getByRole("button", { name: "Create file" }).click()
  await page.getByRole("textbox", { name: "Edit recovery-error.md" }).fill("COMPLETE\nNew run output.")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByRole("status")).toHaveText("Saved recovery-error.md")
  await page.route("**/api/files/recovery-error.md/run", (route) => route.fulfill({ status: 503, json: { error: "Recovery offline" } }))
  await page.reload()
  await expect(page.getByRole("alert")).toContainText("Could not recover output for recovery-error.md")
  await expect(page.getByRole("textbox", { name: "Edit recovery-error.md" })).toHaveValue("COMPLETE\nNew run output.")
  await page.unroute("**/api/files/recovery-error.md/run")
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route("**/api/files/recovery-error.md/run/log", async (route) => {
    await held
    await route.fulfill({ json: { id: "old-run", name: "recovery-error.md", status: "completed", output: "stale recovered output", truncated: false, recoverable: false } })
  })
  const requested = page.waitForRequest("**/api/files/recovery-error.md/run/log")
  await page.getByRole("button", { name: "Load nohup output" }).click()
  await requested
  await expect(page.getByRole("button", { name: "Loading output...", exact: true })).toBeDisabled()
  page.once("dialog", (dialog) => dialog.accept())
  await page.getByRole("button", { name: "Save & run" }).click()
  await expect(page.getByLabel("Run output")).toContainText("New run output.")
  const recovered = page.waitForResponse("**/api/files/recovery-error.md/run/log")
  release()
  await recovered
  await expect(page.getByLabel("Run output")).not.toContainText("stale recovered output")
})

for (const remoteStatus of ["completed", "failed (exit status: 255)"]) {
  test(`load nohup distinguishes SSH exit 255 from verified ${remoteStatus}`, async ({ page }) => {
    const name = remoteStatus === "completed" ? "ssh-255-completed.md" : "ssh-255-failed.md"
    await page.goto(url)
    await page.getByRole("textbox", { name: "New filename" }).fill(name)
    await page.getByRole("button", { name: "Create file" }).click()
    const editor = page.getByRole("textbox", { name: `Edit ${name}`, exact: true })
    await editor.fill("Saved spec")
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(page.getByRole("status")).toHaveText(`Saved ${name}`)
    const cached = { id: randomUUID(), name, status: "failed (exit status: 255)", output: "Cached build output\n[failed (exit status: 255)]", recoverable: true, continuable: true, truncated: false }
    let connected = false
    await page.route(`**/api/files/${name}/run`, (route) => route.fulfill({ json: cached }))
    await page.route(`**/api/runs/${cached.id}`, (route) => route.fulfill({ json: cached }))
    await page.route(`**/api/files/${name}/run/log`, (route) => route.fulfill({ json: connected
      ? { ...cached, status: remoteStatus, output: "Verified remote log", recoverable: false }
      : { ...cached, status: "unavailable (SSH log recovery exited with status 255; Permission denied (publickey))" } }))
    await page.reload()
    await expect(page.getByLabel("Run output")).toHaveText(cached.output)
    await page.clock.install()
    await page.clock.pauseAt(new Date(Date.now() + 1000))
    const writes: string[] = []
    page.on("request", (request) => { if (request.url().includes("/api/") && request.method() !== "GET") writes.push(request.url()) })
    await editor.fill("Unsaved edits stay in the editor")
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.getByText("Exit 255 does not confirm", { exact: false })).toBeVisible()
    await expect(page.getByRole("button", { name: "Save & run" })).toBeEnabled()
    await expect(page.getByRole("button", { name: "Save & run" })).toHaveAttribute("title", /queue snapshot until successful finalization/)
    await expect(page.getByRole("button", { name: "Send & continue" })).toBeDisabled()
    await page.getByRole("button", { name: "Load nohup output" }).click()
    await expect(page.getByRole("alert")).toContainText("Permission denied (publickey)")
    await expect(page.getByRole("alert")).toContainText("Showing cached output")
    await expect(page.getByLabel("Run output")).toHaveText(cached.output)
    await expect(page.getByRole("status")).not.toContainText("Loaded")

    connected = true
    await page.getByRole("button", { name: "Load nohup output" }).click()
    await expect(page.getByLabel("Run output")).toHaveText("Verified remote log")
    await expect(page.getByRole("status")).toHaveText(`Loaded ${name}.out`)
    await expect(page.getByRole("alert")).toBeHidden()
    await expect(page.getByText("Exit 255 does not confirm", { exact: false })).toBeHidden()
    if (remoteStatus === "completed") await expect(page.getByRole("button", { name: "Use recommended & continue" })).toBeEnabled()
    else {
      await expect(page.getByText("The remote run recorded exit 255.", { exact: false })).toBeVisible()
      await expect(page.getByRole("button", { name: "Use recommended & continue" })).toBeDisabled()
    }
    await expect(editor).toHaveValue("Unsaved edits stay in the editor")
    expect(writes).toEqual([])
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  })
}

test("unavailable recovered runs keep polling without permitting duplicate builds", async ({ page }) => {
  await page.goto(url)
  await page.getByRole("textbox", { name: "New filename" }).fill("recover-poll.md")
  await page.getByRole("button", { name: "Create file" }).click()
  await page.getByRole("textbox", { name: "Edit recover-poll.md" }).fill("Pending requirement")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByRole("status")).toHaveText("Saved recover-poll.md")
  const recovered = { id: "recover-poll", name: "recover-poll.md", status: "unavailable (SSH offline)", output: "cached output", truncated: false, recoverable: true }
  await page.route("**/api/files/recover-poll.md/run", (route) => route.fulfill({ json: recovered }))
  let polls = 0
  await page.route("**/api/runs/recover-poll", (route) => route.fulfill({ json: ++polls === 1 ? recovered : { ...recovered, status: "completed", output: "reconnected output", recoverable: false } }))
  await page.reload()
  await expect(page.getByLabel("Run output")).toHaveText("cached output")
  await expect(page.getByRole("button", { name: "Save & run" })).toBeDisabled()
  await expect(page.getByLabel("Run output")).toHaveText("reconnected output")
  await expect(page.getByRole("button", { name: "Save & run" })).toBeEnabled()
})

test("unavailable polls preserve newer disk output until recovery succeeds", async ({ page }) => {
  await page.goto(url)
  await page.getByRole("textbox", { name: "New filename" }).fill("cached-poll.md")
  await page.getByRole("button", { name: "Create file" }).click()
  await page.getByRole("textbox", { name: "Edit cached-poll.md" }).fill("Pending requirement")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByRole("status")).toHaveText("Saved cached-poll.md")
  const cached = { id: "cached-poll", name: "cached-poll.md", status: "unavailable (remote run directory missing)", output: "old server cache", truncated: false, recoverable: true }
  await page.route("**/api/files/cached-poll.md/run", (route) => route.fulfill({ json: cached }))
  let loaded = false
  let restored = false
  let unavailablePolls = 0
  await page.route("**/api/files/cached-poll.md/run/log", (route) => {
    loaded = true
    return route.fulfill({ json: { ...cached, status: "detached", output: "newer disk output", truncated: true } })
  })
  await page.route("**/api/runs/cached-poll", (route) => {
    if (loaded && !restored) unavailablePolls++
    return route.fulfill({ json: restored ? { ...cached, status: "completed", output: "reconnected output", recoverable: false } : cached })
  })
  const builds: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/runs")) builds.push(request.url())
  })
  await page.reload()
  await expect(page.getByLabel("Run output")).toHaveText("old server cache")
  await page.getByRole("button", { name: "Load nohup output" }).click()
  await expect.poll(() => unavailablePolls).toBeGreaterThanOrEqual(2)
  await expect(page.getByLabel("Run output")).toHaveText("newer disk output")
  await expect(page.getByText("Older output was truncated; showing the latest 256 KiB.")).toBeVisible()
  await expect(page.getByRole("button", { name: "Save & run" })).toBeDisabled()
  restored = true
  await expect(page.getByLabel("Run output")).toHaveText("reconnected output")
  await expect(page.getByText("Older output was truncated; showing the latest 256 KiB.")).toBeHidden()
  await expect(page.getByRole("button", { name: "Save & run" })).toBeEnabled()
  expect(builds).toEqual([])
})

test("load nohup output reports a missing directory and browses retained logs without launching", async ({ page }) => {
  await page.goto(url)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole("textbox", { name: "New filename" }).fill("log-file.md")
  await page.getByRole("button", { name: "Create file" }).click()
  const editor = page.getByRole("textbox", { name: "Edit log-file.md" })
  await editor.fill("COMPLETE\nRead the background log.")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  const load = page.getByRole("button", { name: "Load nohup output" })
  await load.click()
  await expect(page.getByRole("status")).toHaveText("No saved run output for log-file.md. Save & run to create one.")
  const started = page.waitForResponse((response) => response.url().endsWith("/api/runs") && response.request().method() === "POST")
  page.once("dialog", (dialog) => dialog.accept())
  await page.getByRole("button", { name: "Save & run" }).click()
  const { id } = await (await started).json() as { id: string }
  await expect(page.getByRole("region", { name: "Output and logs pane" }).getByText("Builder / completed", { exact: true })).toBeVisible()
  const launches = await readFile(path.join(directory, "launches"), "utf8")
  const log = path.join(directory, "remote-project", ".spec-runs", `run-${id}`, "log-file.md.out")
  await appendFile(log, "\nFresh from disk, not cached output. <script>alert(1)</script>\n")
  const output = page.getByLabel("Run output")
  await expect(output).not.toContainText("Fresh from disk")
  await editor.fill("Unsaved editor buffer")
  // Isolate log recovery from focused autosave clearing its transient alerts.
  await page.evaluate(() => window.dispatchEvent(new Event("blur")))
  await load.click()
  await expect(output).toContainText("Fresh from disk, not cached output. <script>alert(1)</script>")
  await expect(page.getByRole("status")).toHaveText("Loaded log-file.md.out")
  await expect(editor).toHaveValue("Unsaved editor buffer")
  await rm(log)
  await load.click()
  await expect(page.getByRole("alert")).toContainText("Showing cached output, which may be incomplete.")
  await expect(page.getByRole("status")).not.toContainText("Loaded")
  await expect(output).toContainText("Fresh from disk")
  await rm(path.dirname(log), { recursive: true })
  await load.click()
  await expect(page.getByRole("alert")).toContainText("remote run directory missing")
  await expect(page.getByRole("alert")).toContainText(id)
  await expect(output).toContainText("Fresh from disk")
  const cached = await output.textContent()
  const retainedId = randomUUID()
  const retainedDirectory = path.join(path.dirname(path.dirname(log)), `run-${retainedId}`)
  await mkdir(retainedDirectory, { mode: 0o700 })
  await writeFile(path.join(retainedDirectory, "status"), "0\n", { mode: 0o600 })
  await writeFile(path.join(retainedDirectory, "log-file.md.out"), "Historical same-name output. <script>alert(1)</script>\n", { mode: 0o600 })
  const builds: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/runs")) builds.push(request.url())
  })
  const listed = page.waitForResponse("**/api/files/log-file.md/retained-runs")
  await page.getByRole("button", { name: "Browse retained runs" }).click()
  const listing = await listed
  expect(listing.request().method()).toBe("GET")
  expect(await listing.json()).toEqual({ runs: [{ id: retainedId, modified: expect.any(Number) }], truncated: false })
  const picker = page.getByLabel("Retained runs for log-file.md (log updated)")
  await expect(picker.locator(`option[value="${retainedId}"]`)).toContainText(retainedId)
  const selected = page.waitForResponse(`**/api/files/log-file.md/retained-runs/${retainedId}/log`)
  await picker.selectOption(retainedId)
  const historical = await selected
  expect(historical.ok()).toBe(true)
  expect(historical.request().method()).toBe("GET")
  await expect(output).toHaveText("Historical same-name output. <script>alert(1)</script>\n")
  const snapshot = page.getByText("Read-only snapshot from run")
  await expect(snapshot).toContainText(retainedId)
  await expect(snapshot).toContainText(id)
  await expect(snapshot).toContainText("remote run directory missing")
  await expect(page.getByRole("button", { name: "Use recommended & continue" })).toBeDisabled()
  await expect(page.getByRole("button", { name: "Stop run" })).toBeHidden()
  await expect(page.getByLabel("Feedback to build session")).toBeHidden()
  await expect(editor).toHaveValue("Unsaved editor buffer")
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.getByRole("button", { name: "Return to associated output" }).click()
  await expect(output).toHaveText(cached!)
  await expect(snapshot).toBeHidden()
  await expect(page.getByRole("region", { name: "Output and logs pane" }).getByText(/^Builder \/ unavailable.*remote run directory missing/)).toBeVisible()
  await expect(editor).toHaveValue("Unsaved editor buffer")
  expect(builds).toEqual([])
  expect(await readFile(path.join(directory, "launches"), "utf8")).toBe(launches)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

test("retained snapshots cannot resolve an unavailable run and missing selections preserve historical output", async ({ page }) => {
  await page.goto(url)
  await page.getByRole("textbox", { name: "New filename" }).fill("retained-poll.md")
  await page.getByRole("button", { name: "Create file" }).click()
  await page.getByRole("textbox", { name: "Edit retained-poll.md" }).fill("Pending requirement")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByRole("status")).toHaveText("Saved retained-poll.md")
  const original = { id: randomUUID(), name: "retained-poll.md", status: "unavailable (remote run directory missing)", output: "Original cached output", truncated: false, recoverable: true, continuable: true }
  const alternate = { ...original, id: randomUUID(), status: "completed", output: "Historical completed output", recoverable: false }
  const missing = randomUUID()
  const endpoint = "**/api/files/retained-poll.md/retained-runs"
  await page.route("**/api/files/retained-poll.md/run", (route) => route.fulfill({ json: original }))
  let polls = 0
  await page.route(`**/api/runs/${original.id}`, (route) => {
    polls++
    return route.fulfill({ json: original })
  })
  let discoveryAvailable = false
  await page.route(endpoint, (route) => discoveryAvailable
    ? route.fulfill({ json: { runs: [alternate.id, missing].map((id) => ({ id, modified: 1700000000 })), truncated: true } })
    : route.fulfill({ status: 502, json: { error: "SSH unavailable" } }))
  await page.route(`${endpoint}/${alternate.id}/log`, (route) => route.fulfill({ json: alternate }))
  await page.route(`${endpoint}/${missing}/log`, (route) => route.fulfill({ status: 404, json: { error: "Selected retained log is missing" } }))
  const mutations: string[] = []
  const alternatePolls: string[] = []
  page.on("request", (request) => {
    if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/")) mutations.push(request.url())
    if (request.url().endsWith(`/api/runs/${alternate.id}`)) alternatePolls.push(request.url())
  })
  await page.reload()
  const output = page.getByLabel("Run output")
  const run = page.getByRole("button", { name: "Save & run" })
  await expect(output).toHaveText(original.output)
  await expect(run).toBeEnabled()
  await expect(run).toHaveAttribute("title", /queue snapshot until successful finalization/)
  await page.getByRole("textbox", { name: "Edit retained-poll.md" }).fill("Unsaved retained-run edits")
  await page.getByRole("button", { name: "Browse retained runs" }).click()
  await expect(page.getByRole("alert")).toContainText("SSH unavailable")
  await page.getByRole("button", { name: "Dismiss error" }).click()
  await expect(page.getByText("Retained-run search did not complete. Retry Browse retained runs.")).toBeVisible()
  await expect(page.getByText("No matching retained logs found", { exact: false })).toBeHidden()
  await expect(output).toHaveText(original.output)
  discoveryAvailable = true
  await page.getByRole("button", { name: "Browse retained runs" }).click()
  const picker = page.getByLabel("Retained runs for retained-poll.md (log updated)")
  await picker.selectOption(alternate.id)
  await expect(output).toHaveText(alternate.output)
  await expect(page.getByText("Search limit reached. This list is incomplete and may omit newer runs.")).toBeVisible()
  await expect(run).toBeEnabled()
  await expect(page.getByRole("button", { name: "Use recommended & continue" })).toBeDisabled()
  await expect(page.getByRole("button", { name: "Send & continue" })).toBeHidden()
  await expect(page.getByRole("button", { name: "Stop run" })).toBeHidden()
  const before = polls
  await expect.poll(() => polls, { timeout: 7000 }).toBeGreaterThan(before)
  await expect(output).toHaveText(alternate.output)
  await picker.selectOption(missing)
  await expect(page.getByRole("alert")).toContainText("Selected retained log is missing")
  await expect(page.getByRole("alert")).toContainText("Existing output was not replaced")
  await expect(output).toHaveText(alternate.output)
  await expect(picker).toHaveValue(alternate.id)
  await expect(run).toBeEnabled()
  await expect(page.getByRole("button", { name: "Use recommended & continue" })).toBeDisabled()
  await expect(page.getByRole("button", { name: "Stop run" })).toBeHidden()
  await page.getByRole("button", { name: "Return to associated output" }).click()
  await expect(output).toHaveText(original.output)
  await expect(run).toBeEnabled()
  await expect(page.getByRole("button", { name: "Stop run" })).toBeVisible()
  await expect(page.getByRole("textbox", { name: "Edit retained-poll.md" })).toHaveValue("Unsaved retained-run edits")
  // Autosaving the editor must not clear historical output or trigger remote mutations.
  expect(mutations).toEqual([new URL("/api/files/retained-poll.md", url).href])
  expect(alternatePolls).toEqual([])
})

test("delayed retained reads cannot replace output after switching tabs or starting a new build", async ({ page }) => {
  await page.goto(url)
  await page.getByRole("textbox", { name: "New filename" }).fill("retained-delay.md")
  await page.getByRole("button", { name: "Create file" }).click()
  await page.getByRole("textbox", { name: "Edit retained-delay.md" }).fill("COMPLETE\nNew build replaces historical request.")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByRole("status")).toHaveText("Saved retained-delay.md")
  await page.getByRole("textbox", { name: "New filename" }).fill("retained-other.md")
  await page.getByRole("button", { name: "Create file" }).click()
  await page.getByRole("textbox", { name: "Edit retained-other.md" }).fill("COMPLETE\nOther tab output.")
  page.once("dialog", (dialog) => dialog.accept())
  await page.getByRole("button", { name: "Save & run" }).click()
  const output = page.getByLabel("Run output")
  await expect(page.getByRole("region", { name: "Output and logs pane" }).getByText("Builder / completed", { exact: true })).toBeVisible()
  await expect(output).toContainText("Other tab output.")
  const otherOutput = await output.textContent()
  const tabs = page.getByRole("navigation", { name: "Editor tabs" })
  const id = randomUUID()
  const endpoint = "**/api/files/retained-delay.md/retained-runs"
  await page.route(endpoint, (route) => route.fulfill({ json: { runs: [{ id, modified: 1700000000 }], truncated: false } }))
  for (const action of ["switch tab", "new build"]) {
    await tabs.getByRole("button", { name: "retained-delay.md", exact: true }).click()
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    await page.route(`${endpoint}/${id}/log`, async (route) => {
      await held
      await route.fulfill({ json: { id, name: "retained-delay.md", status: "completed", output: "Stale historical response", truncated: false, recoverable: false, continuable: false } })
    })
    try {
      await page.getByRole("button", { name: "Browse retained runs" }).click()
      const requested = page.waitForRequest(`${endpoint}/${id}/log`)
      await page.getByLabel("Retained runs for retained-delay.md (log updated)").selectOption(id)
      await requested
      await expect(page.getByText("Loading retained output...")).toBeVisible()
      if (action === "switch tab") {
        await tabs.getByRole("button", { name: "retained-other.md", exact: true }).click()
        await expect(output).toHaveText(otherOutput!)
      } else {
        page.once("dialog", (dialog) => dialog.accept())
        await page.getByRole("button", { name: "Save & run" }).click()
        await expect(page.getByRole("region", { name: "Output and logs pane" }).getByText("Builder / completed", { exact: true })).toBeVisible()
        await expect(output).toContainText("New build replaces historical request.")
      }
      const newer = await output.textContent()
      const responded = page.waitForResponse(`${endpoint}/${id}/log`)
      release()
      await (await responded).finished()
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
      await expect(output).toHaveText(newer!)
      await expect(page.getByText("Read-only snapshot from run")).toBeHidden()
      await expect(page.getByLabel("Retained runs for retained-delay.md (log updated)")).toBeHidden()
    } finally {
      release()
      await page.unroute(`${endpoint}/${id}/log`)
    }
  }
})

test("slow nohup loading is not discarded by live output polling", async ({ page }) => {
  await page.goto(url)
  await page.getByRole("textbox", { name: "New filename" }).fill("slow-log.md")
  await page.getByRole("button", { name: "Create file" }).click()
  await page.getByRole("textbox", { name: "Edit slow-log.md" }).fill("Pending requirement")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByRole("status")).toHaveText("Saved slow-log.md")
  const running = { id: "slow-log", name: "slow-log.md", status: "running", output: "cached live output", truncated: false, recoverable: true }
  await page.route("**/api/files/slow-log.md/run", (route) => route.fulfill({ json: running }))
  await page.route("**/api/runs/slow-log", (route) => route.fulfill({ json: running }))
  await page.route("**/api/files/slow-log.md/run/log", async (route) => {
    // Keep the disk read open longer than the live polling interval.
    await new Promise((resolve) => setTimeout(resolve, 1500))
    await route.fulfill({ json: { ...running, status: "completed", output: "finished output from disk", recoverable: false } })
  })
  await page.reload()
  await expect(page.getByLabel("Run output")).toHaveText("cached live output")
  await page.getByRole("button", { name: "Load nohup output" }).click()
  await expect(page.getByRole("button", { name: "Loading output...", exact: true })).toBeDisabled()
  await expect(page.getByRole("status")).toHaveText("Loaded slow-log.md.out")
  await expect(page.getByLabel("Run output")).toHaveText("finished output from disk")
  await expect(page.getByRole("button", { name: "Stop run" })).toBeHidden()
})

test("closing the browser does not cancel an admitted build", async ({ page, request }) => {
  await page.goto(url)
  await page.getByRole("textbox", { name: "New filename" }).fill("browser-close.md")
  await page.getByRole("button", { name: "Create file" }).click()
  await page.getByRole("textbox", { name: "Edit browser-close.md" }).fill("BROWSER\nKeep working without the editor.")
  const started = page.waitForResponse((response) => response.url().endsWith("/api/runs") && response.request().method() === "POST")
  page.once("dialog", (dialog) => dialog.accept())
  await page.getByRole("button", { name: "Save & run" }).click()
  const { id } = await (await started).json() as { id: string }
  await expect(page.getByLabel("Run output")).toContainText("fixture stdout: BROWSER")
  await page.close()
  const endpoint = new URL(`/api/runs/${id}`, url).href
  const headers = { Authorization: `Bearer ${new URLSearchParams(new URL(url).hash.slice(1)).get("token")}` }
  expect((await (await request.get(endpoint, { headers })).json()).status).toBe("running")
  await writeFile(path.join(directory, "finish-browser"), "")
  await expect.poll(async () => (await (await request.get(endpoint, { headers })).json()).status).toBe("completed")
  expect((await (await request.get(endpoint, { headers })).json()).output).toContain("finished after browser close")
})

test("startup restores live and completed output after server restart without relaunch", async ({ page }) => {
  await page.goto(url)
  await page.getByRole("textbox", { name: "New filename" }).fill("detached.md")
  await page.getByRole("button", { name: "Create file" }).click()
  await page.getByRole("textbox", { name: "Edit detached.md" }).fill("DETACH\nKeep working after shutdown.")
  page.once("dialog", (dialog) => dialog.accept())
  await page.getByRole("button", { name: "Save & run" }).click()
  const output = page.getByLabel("Run output")
  await expect(output).toContainText("fixture stdout: DETACH")
  const session = (await output.textContent())!.match(/\[remote\] session: (.+) \(detached\.md\.out,/)
  expect(session).not.toBeNull()
  const remoteDirectory = session![1]
  const launches = await readFile(path.join(directory, "launches"), "utf8")
  const buildRequests: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/runs")) buildRequests.push(request.url())
  })
  await page.reload()
  await expect(page.getByRole("textbox", { name: "Edit detached.md" })).toHaveValue("DETACH\nKeep working after shutdown.")
  await expect(output).toContainText("fixture stdout: DETACH")
  await expect(readFile(path.join(remoteDirectory, "status"), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    await new Promise<void>((resolve) => {
      server.once("exit", () => resolve())
      server.kill(signal)
    })
    await startServer()
    await page.goto("about:blank")
    await page.goto(url)
    await expect(page.getByRole("textbox", { name: "Edit detached.md" })).toHaveValue("DETACH\nKeep working after shutdown.")
    await expect(output).toContainText("fixture stdout: DETACH")
    await expect(page.getByRole("button", { name: "Stop run" })).toBeVisible()
    await expect(page.getByRole("button", { name: "Save & run" })).toBeEnabled()
    await expect(page.getByRole("button", { name: "Save & run" })).toHaveAttribute("title", /queue snapshot until successful finalization/)
    expect(await readFile(path.join(directory, "launches"), "utf8")).toBe(launches)
  }
  const editor = page.getByRole("textbox", { name: "Edit detached.md" })
  await editor.fill("Unsaved edits must survive output recovery.")
  const recovered = page.waitForResponse("**/api/files/detached.md/run/log")
  await page.getByRole("button", { name: "Load nohup output" }).click()
  expect((await recovered).ok()).toBe(true)
  await expect(editor).toHaveValue("Unsaved edits must survive output recovery.")
  expect(await readFile(path.join(workspace, "detached.md"), "utf8")).toBe("DETACH\nKeep working after shutdown.")
  await editor.fill("DETACH\nKeep working after shutdown.")
  await writeFile(path.join(directory, "finish-detached"), "")
  await expect.poll(async () => readFile(path.join(remoteDirectory, "status"), "utf8").catch(() => "running")).toBe("0\n")
  expect(await readFile(path.join(remoteDirectory, "detached.md.out"), "utf8")).toContain("finished after server shutdown")
  await expect(readFile(path.join(remoteDirectory, "snapshot.md"), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  await expect(output).toContainText("finished after server shutdown")
  await expect(page.getByRole("region", { name: "Output and logs pane" }).getByText("Builder / completed", { exact: true })).toBeVisible()
  await new Promise<void>((resolve) => {
    server.once("exit", () => resolve())
    server.kill("SIGTERM")
  })
  await startServer(false)
  await page.goto("about:blank")
  await page.goto(url)
  await expect(output).toContainText("finished after server shutdown")
  await expect(page.getByRole("button", { name: "Stop run" })).toBeHidden()
  await expect(page.getByRole("button", { name: "Save & run" })).toBeDisabled()
  await expect(page.getByRole("button", { name: "Load nohup output" })).toBeDisabled()
  expect(await readFile(path.join(directory, "launches"), "utf8")).toBe(launches)
  expect(buildRequests).toEqual([])
})
