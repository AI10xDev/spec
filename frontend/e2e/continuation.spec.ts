import "./retirement-guard"
import { test, expect } from "@playwright/test"
import type { Page } from "@playwright/test"
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Output } from "../src/tabs"

let server: ChildProcess
let directory: string
let url: string

// Use the existing local-server fixture pattern; all API traffic is mocked.
test.beforeAll(async () => {
  directory = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "spec-continuation-e2e-"))
  server = spawn(path.resolve("../backend/target/debug/spec"), [], {
    cwd: path.resolve("../backend"),
    env: { ...process.env, SPEC_WORKSPACE: directory, SPEC_PORT: "0", SPEC_UI_DIR: process.env.SPEC_E2E_UI_DIR ?? path.resolve("dist"), SPEC_SSH_TARGET: undefined, SPEC_SSH_WORKSPACE: undefined, SPEC_SSH_KEY: undefined, SPEC_SSH_BINARY: undefined, SPEC_AI_ENV_FILE: "/dev/null" },
    stdio: ["ignore", "pipe", "pipe"],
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
})

test.afterAll(async () => {
  if (server?.pid && server.exitCode === null && server.signalCode === null) {
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => server.kill("SIGKILL"), 10_000)
      server.once("exit", () => { clearTimeout(timeout); resolve() })
      server.kill("SIGTERM")
    })
  }
  if (directory) await rm(directory, { recursive: true, force: true })
})

const completed = { id: "prior-harness", name: "first.md", status: "completed", output: "Original logs: use the recommended option?", truncated: false, recoverable: false, continuable: true }
const running = { ...completed, status: "running", recoverable: true }
const second = { ...completed, id: "other-harness", name: "second.md", output: "Independent second-file logs" }
const buttonName = "Use recommended & continue"
const savedBuild = { parent_id: running.id, name: "first.md", revision: "acknowledged-snapshot", status: "waiting" }
const builder = { ...completed, stage: "builder" as const, approvable: true, report: "Validated builder plan\nImplement <safely> and verify end-to-end.", truncated: true }

for (const result of ["completed", "feedback draft", "running", "different run", "unavailable", "request failed", "missing run"] as const) {
  test(`idle Builder approval checks remote completion: ${result}`, async ({ page }) => {
    await page.clock.install()
    const initial = { ...builder, status: "running", recoverable: true, approvable: false, report: null }
    const { writes, errors } = await workspace(page, initial)
    let reads = 0
    let recovered = false
    await page.route("**/api/runs/prior-harness", route => route.fulfill({ json: recovered ? builder : initial }))
    await page.route("**/api/files/first.md/run/log", route => {
      reads++
      recovered = result === "completed" || result === "feedback draft"
      if (result === "request failed") return route.fulfill({ status: 502, json: { error: "SSH unavailable" } })
      return route.fulfill({ json: recovered ? builder
        : result === "different run" ? { ...builder, id: "replacement-builder" }
        : result === "unavailable" ? { ...initial, status: "unavailable (SSH failed)" }
        : result === "missing run" ? null
        : initial })
    })
    if (result === "feedback draft") await page.getByLabel("Feedback to build session").fill("Unsent plan revision")
    const approve = page.getByRole("button", { name: "Approve & implement", exact: true })
    await expect(approve).toBeDisabled()
    await page.clock.runFor(29_000)
    expect(reads).toBe(0)
    await page.clock.runFor(3_000)
    await expect.poll(() => reads).toBe(1)
    if (result === "completed") {
      await expect(approve).toBeEnabled()
      await expect(page.getByRole("region", { name: "Builder report", exact: true })).toContainText(builder.report)
    } else {
      await expect(approve).toBeDisabled()
      if (result === "feedback draft") {
        await expect(approve).toHaveAccessibleDescription(/clear the feedback draft/)
        await expect(page.getByLabel("Feedback to build session")).toHaveValue("Unsent plan revision")
      } else await expect(page.getByRole("region", { name: "Builder report", exact: true })).toHaveCount(0)
    }
    await page.clock.runFor(5_000)
    expect(reads).toBe(1)
    await expect(page.getByRole("textbox", { name: "Edit first.md", exact: true })).toHaveValue("Saved first.md")
    expect(writes).toEqual([])
    expect(errors).toEqual([])
  })
}

for (const wake of ["focus", "online", "pageshow", "visibilitychange", "deadline"]) {
  test(`stalled output polling recovers on ${wake} without relaunching`, async ({ page }) => {
    await page.clock.install()
    const initial = { ...running, stage: "builder" as const, output: "# Todos (Builder)\n[ ] Verify recovery\n\n" }
    const { writes, errors } = await workspace(page, initial)
    let reads = 0
    let release!: () => void
    const stalled = new Promise<void>(resolve => { release = resolve })
    await page.route("**/api/runs/prior-harness", async route => {
      if (++reads === 1) {
        await stalled
        // An obsolete response must not roll the UI back after reconnection.
        await route.fulfill({ json: initial }).catch(() => {})
      } else {
        await route.fulfill({ json: { ...initial, output: "# Todos (Builder)\n[✓] Verify recovery\n\nRecovered log after inactivity" } })
      }
    })
    await expect.poll(() => reads).toBe(1)
    if (wake === "deadline") {
      await page.clock.runFor(60_100)
      await expect(page.getByRole("region", { name: "Output and logs pane" }).locator(".badge")).toContainText("connection unavailable")
      await expect(page.getByLabel("Run output")).toHaveText(initial.output)
      await page.clock.runFor(2600)
    } else {
      await page.evaluate(event => {
        if (event === "visibilitychange") document.dispatchEvent(new Event(event))
        else window.dispatchEvent(new Event(event))
      }, wake)
    }
    try {
      await expect(page.getByLabel("Run output")).toContainText("Recovered log after inactivity")
      await expect(page.getByRole("region", { name: "Build progress for first.md", exact: true }).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100")
      await expect(page.getByRole("region", { name: "Output and logs pane" }).locator(".badge")).not.toContainText("connection unavailable")
    } finally { release() }
    await expect(page.getByLabel("Run output")).toContainText("Recovered log after inactivity")
    await expect(page.getByRole("textbox", { name: "Edit first.md" })).toHaveValue("Saved first.md")
    expect(writes).toEqual([])
    expect(errors).toEqual([])
  })
}

async function workspace(page: Page, output: (Output & { continuable?: boolean }) | null = completed, execution = true, mode: "manual" | "adaptive" = "manual") {
  const writes: { path: string; method: string; body: unknown }[] = []
  const dialogs: string[] = []
  const errors: string[] = []
  page.on("request", (request) => {
    if (request.url().includes("/api/") && request.method() !== "GET") writes.push({ path: new URL(request.url()).pathname, method: request.method(), body: request.postDataJSON() })
  })
  page.on("dialog", async (dialog) => { dialogs.push(dialog.message()); await dialog.dismiss() })
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/api/**", async (route) => {
    const request = route.request()
    const pathname = new URL(request.url()).pathname
    if (request.method() !== "GET") return route.fulfill({ status: 500, json: { error: "Unexpected write" } })
    if (pathname === "/api/config") return route.fulfill({ json: { execution, completion: false, chat: false, realtime: false, azureRealtime: false } })
    if (pathname === "/api/files") return route.fulfill({ json: ["first.md", "second.md"].map((name) => ({ name, modified: 0, bytes: 10 })) })
    if (pathname === "/api/repository") return route.fulfill({ json: { connected: true, dirty: true, directory: "/fixture", model: "fixture-model" } })
    if (pathname === "/api/queued-builds") return route.fulfill({ json: [] })
    for (const name of ["first.md", "second.md"]) {
      if (pathname === `/api/files/${name}`) return route.fulfill({ json: { name, content: `Saved ${name}`, revision: "revision-1" } })
      if (pathname === `/api/files/${name}/run` || pathname === `/api/files/${name}/run/log`) return route.fulfill({ json: name === "first.md" ? output : second })
    }
    if (pathname === `/api/runs/${output?.id}`) return route.fulfill({ json: output })
    return route.fulfill({ status: 404, json: { error: `Unexpected request: ${pathname}` } })
  })
  await page.goto(url)
  await page.getByRole("tabpanel").getByRole("button", { name: /first\.md/ }).click()
  await expect(page.getByRole("textbox", { name: "Edit first.md" })).toHaveValue("Saved first.md")
  if (output) await expect(page.getByLabel("Run output")).toHaveText(output.output)
  if (execution && mode === "manual") await page.getByLabel("Implementation handoff", { exact: true }).selectOption("manual")
  return { writes, dialogs, errors }
}

for (const width of [1440, 390, 320]) {
  test(`adaptive launch captures mode without a dialog at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const { writes, dialogs, errors } = await workspace(page, null, true, "adaptive")
    await expect(page.getByLabel("Implementation handoff", { exact: true })).toHaveValue("adaptive")
    await expect(page.getByText(/Risk assessment is not a safety guarantee/)).toBeVisible()
    await page.waitForTimeout(600)
    expect(writes).toEqual([])
    await page.route("**/api/files/first.md", route => route.fulfill({ json: { name: "first.md", content: "Saved first.md", revision: "saved-revision" } }))
    await page.route("**/api/runs", route => route.fulfill({ json: { id: "adaptive-builder" } }))
    await page.route("**/api/runs/adaptive-builder", route => route.fulfill({ json: { ...builder, id: "adaptive-builder", handoff: { mode: "adaptive", status: "awaiting_review", reason: "risk_requires_review", child_id: null, authorization: null } } }))
    await page.getByRole("textbox", { name: "Edit first.md" }).press("Control+Enter")
    await expect(page.getByRole("button", { name: "Review & implement", exact: true })).toBeVisible()
    expect(writes).toEqual([
      { path: "/api/files/first.md", method: "PUT", body: { content: "Saved first.md", revision: "revision-1" } },
      { path: "/api/runs", method: "POST", body: { name: "first.md", revision: "saved-revision", handoff_mode: "adaptive" } },
    ])
    expect(dialogs).toEqual([])
    await page.getByLabel("Implementation handoff", { exact: true }).selectOption("manual")
    await expect(page.getByLabel("Implementation handoff status")).toContainText("Auto when safe")
    await page.getByRole("tabpanel").getByRole("button", { name: /second\.md/ }).click()
    await expect(page.getByLabel("Implementation handoff", { exact: true })).toHaveValue("adaptive")
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expect(errors).toEqual([])
  })
}

for (const recovery of ["resume", "retry"]) {
  test(`handoff recovery keeps checking a reserved Integrator after an unknown launch and ${recovery}`, async ({ page }) => {
    const initial = { ...builder, handoff: { mode: "adaptive" as const, status: "assessing", reason: "awaiting_validated_builder", child_id: null as string | null, authorization: null as "adaptive" | null } }
    const { writes, errors } = await workspace(page, initial, true, "adaptive")
    const reserved = { ...initial, handoff: { ...initial.handoff, status: "unknown", reason: "launch_interrupted_no_automatic_retry", child_id: "reserved-child", authorization: "adaptive" } }
    let available = false
    let childReads = 0
    await page.route("**/api/runs/prior-harness", route => route.fulfill({ json: reserved }))
    await page.route("**/api/runs/reserved-child", route => {
      childReads++
      return route.fulfill(available ? { json: { ...running, id: "reserved-child", stage: "integrator", output: "# Todos (Integrator)\n[✓] Recovered implementation\n\nRecovered Integrator logs", handoff: { ...initial.handoff, status: "implementation", reason: "durable_launch_claim", authorization: "adaptive" } } } : { status: 404, json: { error: "Run not found" } })
    })
    await expect(page.getByLabel("Implementation handoff status")).toContainText("Launch outcome is unknown")
    await expect.poll(() => childReads).toBeGreaterThan(0)
    await expect(page.getByRole("alert")).toContainText("status reads will retry without relaunching implementation")
    await expect(page.getByLabel("Run output")).toHaveText(initial.output)
    // Returning to the same main workspace must retry status reads, never approval
    // or execution, even if the saved parent last reported an unknown launch.
    available = true
    if (recovery === "resume") await page.evaluate(() => window.dispatchEvent(new Event("focus")))
    await expect(page.getByLabel("Run output")).toContainText("Recovered Integrator logs")
    await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100")
    await expect(page.getByLabel("Implementation handoff status")).toContainText("This is the linked Integrator")
    await expect(page.getByRole("alert")).toHaveCount(0)
    await expect(page.getByRole("textbox", { name: "Edit first.md" })).toHaveValue("Saved first.md")
    expect(childReads).toBeGreaterThan(0)
    expect(writes).toEqual([])
    expect(errors).toEqual([])
  })
}

for (const mismatch of ["id", "name"]) {
  test(`handoff rejects a mismatched child ${mismatch} and keeps recovering the reserved run`, async ({ page }) => {
    const initial = { ...builder, handoff: { mode: "adaptive" as const, status: "assessing", reason: "awaiting_validated_builder", child_id: null as string | null, authorization: null as "adaptive" | null } }
    const { writes, errors } = await workspace(page, initial, true, "adaptive")
    const child = { ...running, id: "reserved-child", stage: "integrator", output: "Correct Integrator logs" }
    let response = { ...child, [mismatch]: "unrelated-run", output: "WRONG RUN LOGS" }
    await page.route("**/api/runs/prior-harness", route => route.fulfill({ json: { ...initial, handoff: { ...initial.handoff, status: "started", reason: "durable_launch_claim", child_id: child.id, authorization: "adaptive" } } }))
    await page.route("**/api/runs/reserved-child", route => route.fulfill({ json: response }))
    await expect(page.getByRole("alert")).toContainText("Linked run identity did not match")
    await expect(page.getByLabel("Run output")).toHaveText(initial.output)
    response = child
    await expect(page.getByLabel("Run output")).toHaveText(child.output)
    await expect(page.getByRole("alert")).toHaveCount(0)
    expect(writes).toEqual([])
    expect(errors).toEqual([])
  })
}

test("adaptive background handoff follows the child without browser approval or editor replacement", async ({ page }) => {
  let current = { ...builder, handoff: { mode: "adaptive" as const, status: "assessing", reason: "awaiting_validated_builder", child_id: null as string | null, authorization: null as "adaptive" | null } }
  const { writes, dialogs, errors } = await workspace(page, current, true, "adaptive")
  await page.route("**/api/runs/prior-harness", route => route.fulfill({ json: current }))
  await page.route("**/api/runs/automatic-child", route => route.fulfill({ json: { ...completed, id: "automatic-child", stage: "integrator", report: "Implemented and tested", output: "Automatic child logs" } }))
  await page.getByRole("tabpanel").getByRole("button", { name: /second\.md/ }).click()
  current = { ...current, handoff: { ...current.handoff, status: "started", child_id: "automatic-child", authorization: "adaptive" } }
  await page.waitForTimeout(3200)
  await expect(page.getByRole("textbox", { name: "Edit second.md" })).toHaveValue("Saved second.md")
  await expect(page.getByLabel("Run output")).toHaveText(second.output)
  await page.getByRole("navigation", { name: "Editor tabs" }).getByRole("button", { name: /^first\.md/ }).click()
  await expect(page.getByLabel("Run output")).toHaveText("Automatic child logs")
  await expect(page.getByRole("textbox", { name: "Edit first.md" })).toHaveValue("Saved first.md")
  expect(writes).toEqual([]); expect(dialogs).toEqual([]); expect(errors).toEqual([])
})

for (const outcome of ["paused", "failed", "started"]) {
  test(`adaptive pause reports ${outcome} honestly`, async ({ page }) => {
    const current = { ...builder, handoff: { mode: "adaptive" as const, status: "assessing", reason: "awaiting_validated_builder", child_id: null, authorization: null } }
    const { writes } = await workspace(page, current, true, "adaptive")
    await page.route("**/api/runs/prior-harness/handoff/pause", route => route.fulfill(outcome === "failed" ? { status: 500, json: { error: "Pause storage unavailable" } } : { json: { ...current.handoff, status: outcome, reason: outcome === "paused" ? "paused_by_user" : "durable_launch_claim", child_id: outcome === "started" ? "child" : null } }))
    await page.getByRole("button", { name: "Pause automatic handoff", exact: true }).click()
    if (outcome === "failed") { await expect(page.getByRole("alert")).toContainText("Pause storage unavailable"); await expect(page.getByRole("status")).not.toContainText("paused") }
    else if (outcome === "started") await expect(page.getByRole("status")).toContainText("already started")
    else await expect(page.getByRole("status")).toContainText("Automatic handoff paused")
    expect(writes).toEqual([{ path: "/api/runs/prior-harness/handoff/pause", method: "POST", body: {} }])
  })
}

test("adaptive decision polling preserves a newer terminal disk-log snapshot", async ({ page }) => {
  const current = { ...builder, handoff: { mode: "adaptive" as const, status: "assessing", reason: "awaiting_validated_builder", child_id: null, authorization: null } }
  await workspace(page, current, true, "adaptive")
  await page.route("**/api/files/first.md/run/log", route => route.fulfill({ json: { ...current, output: "Newer terminal disk evidence" } }))
  await page.getByRole("button", { name: "Load nohup output", exact: true }).click()
  await expect(page.getByLabel("Run output")).toHaveText("Newer terminal disk evidence")
  await page.waitForTimeout(3000)
  await expect(page.getByLabel("Run output")).toHaveText("Newer terminal disk evidence")
})

test("adaptive needs-input cannot approve and failed pause never sends feedback", async ({ page }) => {
  const current = { ...builder, handoff: { mode: "adaptive" as const, status: "needs_input", reason: "unanswered_input", child_id: null, authorization: null } }
  const { writes } = await workspace(page, current, true, "adaptive")
  await expect(page.getByRole("button", { name: "Review & implement", exact: true })).toBeDisabled()
  await expect(page.getByLabel("Implementation handoff status")).toContainText("exact question")
  await page.route("**/api/runs/prior-harness/handoff/pause", route => route.fulfill({ status: 500, json: { error: "Pause not acknowledged" } }))
  await page.getByLabel("Feedback to build session").fill("Choose A")
  await page.getByRole("button", { name: "Send & revise builder", exact: true }).click()
  await expect(page.getByRole("alert")).toContainText("Pause not acknowledged")
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/handoff/pause", method: "POST", body: {} }])
})

for (const wake of ["focus", "visibilitychange", "online"]) {
  test(`standalone output resumes a stalled read on ${wake} while workspace is hidden`, async ({ page }) => {
    const initial = { ...running, stage: "builder" as const, output: "# Todos (Builder)\n[ ] Check reconnection\n\n" }
    const { writes, errors } = await workspace(page, initial)
    const draft = "Keep this unsent follow-up"
    await page.getByRole("textbox", { name: "Feedback to build session" }).fill(draft)
    const opened = page.waitForEvent("popup")
    await page.getByRole("button", { name: "Maximize output", exact: true }).click()
    const popup = await opened
    popup.on("pageerror", error => errors.push(error.message))
    await expect(popup.getByLabel("Run output")).toHaveText(initial.output)
    // A separate output window can be foregrounded while its polling owner is hidden.
    await page.evaluate(() => Object.defineProperty(document, "hidden", { configurable: true, get: () => true }))
    let reads = 0
    let release!: () => void
    const stalled = new Promise<void>(resolve => { release = resolve })
    await page.route("**/api/runs/prior-harness", async route => {
      if (++reads === 1) {
        await stalled
        await route.fulfill({ json: initial }).catch(() => {})
      } else {
        await route.fulfill({ json: { ...initial, output: "# Todos (Builder)\n[✓] Check reconnection\n\nRecovered in standalone output" } })
      }
    })
    try {
      await expect.poll(() => reads).toBe(1)
      await popup.evaluate(event => {
        if (event === "visibilitychange") document.dispatchEvent(new Event(event))
        else window.dispatchEvent(new Event(event))
      }, wake)
      await expect(popup.getByLabel("Run output")).toContainText("Recovered in standalone output")
      await expect(popup.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100")
      await expect(popup.getByRole("textbox", { name: "Feedback to build session" })).toHaveValue(draft)
      expect(writes).toEqual([])
      expect(errors).toEqual([])
    } finally {
      release()
      await popup.close()
    }
  })
}

for (const width of [1440, 390]) {
  test(`staged approval requires confirmation and starts a fresh integrator at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const { writes, dialogs, errors } = await workspace(page, builder)
    const approve = page.getByRole("button", { name: "Approve & implement", exact: true })
    const report = page.getByRole("region", { name: "Builder report", exact: true })
    await expect(report).toContainText(builder.report)
    await expect(page.getByLabel("Run output", { exact: true })).not.toContainText(builder.report)
    await expect(page.getByText("Older output was truncated; showing the latest 256 KiB.")).toBeVisible()
    await expect(approve).toBeEnabled()
    await approve.click()
    expect(writes).toEqual([])
    expect(dialogs[0]).toContain("end-to-end")
    expect(dialogs[0]).toContain("Tools are automatically approved once per correlated request, with no persistent grants.")
    expect(dialogs[0]).toContain("SPEC_BUILD_AUTO=1 is not authorization.")
    expect(dialogs[0]).toContain("Runtime questions require user input.")
    expect(dialogs[0]).not.toContain("recommended answers")
    expect(dialogs[0]).toContain("fresh integrator")
    page.removeAllListeners("dialog")
    page.on("dialog", async dialog => { dialogs.push(dialog.message()); await dialog.accept() })
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    await page.route("**/api/runs/prior-harness/approve", async route => { await held; await route.fulfill({ json: { id: "fresh-integrator" } }) })
    let releasePoll!: () => void
    const heldPoll = new Promise<void>(resolve => { releasePoll = resolve })
    const integrator = { ...completed, id: "fresh-integrator", stage: "integrator", approvable: false, report: "Implementation and verification report", output: "Integrator finished" }
    await page.route("**/api/runs/fresh-integrator", async route => { await heldPoll; await route.fulfill({ json: integrator }) })
    await approve.evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
    await expect(approve).toBeDisabled()
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled()
    await expect(page.getByRole("button", { name: "Use recommended & revise builder", exact: true })).toBeDisabled()
    await expect.poll(() => writes).toEqual([{ path: "/api/runs/prior-harness/approve", method: "POST", body: {} }])
    await page.getByRole("tabpanel").getByRole("button", { name: /second\.md/ }).click()
    await expect(page.getByLabel("Run output", { exact: true })).toHaveText(second.output)
    release()
    await expect(page.getByRole("status")).toContainText("A fresh integrator")
    await expect(page.getByLabel("Run output", { exact: true })).toHaveText(second.output)
    await page.getByRole("navigation", { name: "Editor tabs" }).getByRole("button", { name: /^first\.md/ }).click()
    await expect(page.getByLabel("Run output", { exact: true })).toHaveText("Starting integrator...")
    await expect(page.getByText("Integrator progress", { exact: true })).toBeVisible()
    await expect(report).toHaveCount(0)
    await expect(approve).toHaveCount(0)
    releasePoll()
    await expect(page.getByRole("region", { name: "Integrator report", exact: true })).toContainText(integrator.report)
    await expect(page.getByRole("button", { name: buttonName, exact: true })).toBeEnabled()
    await page.route("**/api/runs/fresh-integrator/continue", route => route.fulfill({ json: { id: "integrator-revision" } }))
    await page.route("**/api/runs/integrator-revision", route => route.fulfill({ json: { ...integrator, id: "integrator-revision", output: "Integrator follow-up" } }))
    await page.getByLabel("Feedback to build session").fill("Also verify mobile")
    await page.getByRole("button", { name: "Send & continue", exact: true }).click()
    await expect(page.getByLabel("Run output", { exact: true })).toHaveText("Integrator follow-up")
    expect(writes).toEqual([
      { path: "/api/runs/prior-harness/approve", method: "POST", body: {} },
      { path: "/api/runs/fresh-integrator/continue", method: "POST", body: { message: "Also verify mobile" } },
    ])
    expect(dialogs).toHaveLength(2)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expect(errors).toEqual([])
  })
}

test("detached approval confirms in the output window before starting the Integrator", async ({ page }) => {
  const { writes, dialogs } = await workspace(page, builder)
  const opened = page.waitForEvent("popup")
  await page.getByRole("button", { name: "Maximize output" }).click()
  const popup = await opened
  const approve = popup.getByRole("button", { name: "Approve & implement", exact: true })
  const confirmations: string[] = []
  popup.on("dialog", async dialog => {
    confirmations.push(dialog.message())
    if (confirmations.length === 1) await dialog.dismiss()
    else await dialog.accept()
  })
  await approve.click()
  expect(dialogs, "the opener must not own the confirmation").toEqual([])
  expect(confirmations[0]).toContain(builder.id)
  expect(writes).toEqual([])

  await page.route("**/api/runs/prior-harness/approve", route => route.fulfill({ json: { id: "child" } }))
  await page.route("**/api/runs/child", route => route.fulfill({ json: { ...completed, id: "child", stage: "integrator", report: "Verified implementation" } }))
  await approve.click()
  await expect(popup.getByRole("region", { name: "Integrator report", exact: true })).toContainText("Verified implementation")
  expect(confirmations).toHaveLength(2)
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/approve", method: "POST", body: {} }])
})

for (const queued of [false, true]) {
  test(`staged ${queued ? "queued" : "immediate"} feedback revises builder and never approves`, async ({ page }) => {
    let current = { ...builder, ...(queued ? { status: "running", recoverable: true, approvable: false, report: null } : {}) }
    const { writes, dialogs, errors } = await workspace(page, current)
    await page.route("**/api/runs/prior-harness", route => route.fulfill({ json: current }))
    const approve = page.getByRole("button", { name: "Approve & implement", exact: true })
    await page.getByLabel("Feedback to build session").fill("Revise the plan, do not implement")
    await expect(approve).toBeDisabled()
    await page.route("**/api/runs/prior-harness/continue", route => route.fulfill({ json: { id: "revised-builder" } }))
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    await page.route("**/api/runs/revised-builder", async route => { await held; await route.fulfill({ json: { ...builder, id: "revised-builder", report: "Revised validated plan", output: "Builder revision complete" } }) })
    await page.getByRole("button", { name: queued ? "Queue follow-up" : "Send & revise builder", exact: true }).click()
    if (queued) {
      await expect(page.getByRole("region", { name: "Queued follow-ups" })).toContainText("never approve integration")
      expect(writes).toEqual([])
      current = builder
    }
    await expect(page.getByLabel("Run output", { exact: true })).toHaveText("Starting...")
    await expect(page.getByText("Builder progress", { exact: true })).toBeVisible()
    await expect(page.getByRole("region", { name: "Builder report", exact: true })).toHaveCount(0)
    await expect(approve).toBeDisabled()
    release()
    await expect(page.getByRole("region", { name: "Builder report", exact: true })).toContainText("Revised validated plan")
    await expect(approve).toBeEnabled()
    expect(writes).toEqual([{ path: "/api/runs/prior-harness/continue", method: "POST", body: { message: "Revise the plan, do not implement" } }])
    expect(dialogs).toEqual([])
    expect(errors).toEqual([])
  })
}

test("staged stale saved specs remain unapprovable after reload without local edit history", async ({ page }) => {
  const { writes, dialogs, errors } = await workspace(page, builder)
  const approve = page.getByRole("button", { name: "Approve & implement", exact: true })
  await expect(approve).toBeEnabled()
  await page.route("**/api/files/first.md", route => route.fulfill({ json: { name: "first.md", content: "Changed saved spec", revision: "revision-2" } }))
  await page.getByRole("textbox", { name: "Edit first.md", exact: true }).fill("Changed saved spec")
  await expect(page.getByRole("region", { name: "Builder approval" })).toContainText("Editor changes are not covered by this report")
  await expect(page.getByRole("region", { name: "Spec editing pane" }).getByText("Saved", { exact: true })).toBeVisible()
  await expect(approve).toBeDisabled()
  // The backend compares the saved document with the original builder snapshot.
  await page.route("**/api/files/first.md/run{,/log}", route => route.fulfill({ json: { ...builder, approvable: false } }))
  await page.reload()
  await expect(page.getByRole("textbox", { name: "Edit first.md", exact: true })).toHaveValue("Changed saved spec")
  await expect(page.getByRole("region", { name: "Spec editing pane" }).getByText("Saved", { exact: true })).toBeVisible()
  await expect(page.getByRole("region", { name: "Builder report", exact: true })).toContainText(builder.report)
  await expect(page.getByRole("region", { name: "Builder approval" })).not.toContainText("Editor changes are not covered by this report")
  await expect(approve).toBeDisabled()
  await page.getByRole("button", { name: "Load nohup output", exact: true }).click()
  await expect(page.getByRole("status")).toHaveText("Loaded first.md.out")
  await expect(approve).toBeDisabled()
  expect(writes).toEqual([{ path: "/api/files/first.md", method: "PUT", body: { content: "Changed saved spec", revision: "revision-1" } }])
  expect(dialogs).toEqual([])
  expect(errors).toEqual([])
})

test("staged local edits stay unapprovable after autosave until a new builder uses them", async ({ page }) => {
  const { writes, errors } = await workspace(page, builder)
  const approve = page.getByRole("button", { name: "Approve & implement", exact: true })
  await expect(approve).toBeEnabled()
  await page.route("**/api/files/first.md", route => route.fulfill({ json: { name: "first.md", content: "Edited spec", revision: "revision-2" } }))
  await page.getByRole("textbox", { name: "Edit first.md", exact: true }).fill("Edited spec")
  await expect(approve).toBeDisabled()
  await expect.poll(() => writes.some(write => write.method === "PUT")).toBe(true)
  await expect(page.getByRole("region", { name: "Spec editing pane" }).getByText("Saved", { exact: true })).toBeVisible()
  await expect(approve).toBeDisabled()
  await expect(page.getByRole("region", { name: "Builder approval" })).toContainText("even if those edits were autosaved")
  await page.getByRole("button", { name: "Load nohup output", exact: true }).click()
  await expect(approve).toBeDisabled()
  page.removeAllListeners("dialog")
  page.on("dialog", dialog => dialog.accept())
  await page.route("**/api/runs", route => route.fulfill({ json: { id: "new-builder" } }))
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route("**/api/runs/new-builder", async route => { await held; await route.fulfill({ json: { ...builder, id: "new-builder", report: "Plan for edited spec", output: "New builder finished" } }) })
  await page.getByRole("button", { name: "Save & run" }).click()
  await expect(page.getByText("Builder progress", { exact: true })).toBeVisible()
  await expect(page.getByRole("region", { name: "Builder report", exact: true })).toHaveCount(0)
  await expect(approve).toBeDisabled()
  release()
  await expect(page.getByRole("region", { name: "Builder report", exact: true })).toContainText("Plan for edited spec")
  await expect(approve).toBeEnabled()
  expect(writes.filter(write => write.path.startsWith("/api/runs"))).toEqual([{ path: "/api/runs", method: "POST", body: { name: "first.md", revision: "revision-2", handoff_mode: "manual" } }])
  expect(errors).toEqual([])
})

for (const scenario of [
  { name: "server input blocker without adaptive ticket", output: { ...builder, approvable: false, approval_blocker: "Builder needs input; revise it with the missing answer before implementation." }, reason: "Builder needs input" },
  { name: "server saved snapshot mismatch", output: { ...builder, approvable: false, approval_blocker: "The saved spec differs from the snapshot used by this Builder. Save & run a new Builder for the current spec." }, reason: "saved spec differs" },
  { name: "server stopped run after reload", output: { ...builder, approvable: false, approval_blocker: "Stop was requested for this Builder. Its approval is revoked, even if it later completed." }, reason: "Stop was requested" },
  { name: "server remote configuration mismatch", output: { ...builder, approvable: false, approval_blocker: "The execution configuration differs from this Builder's saved configuration." }, reason: "execution configuration differs" },
  { name: "missing eligibility", output: { ...builder, approvable: undefined }, reason: "The server has not marked this Builder approvable" },
  { name: "ineligible", output: { ...builder, approvable: false }, reason: "The server has not marked this Builder approvable" },
  { name: "missing report", output: { ...builder, report: null }, reason: "No validated Builder report is available" },
  { name: "failed", output: { ...builder, status: "failed (7)" }, reason: "This Builder did not complete successfully" },
  { name: "invalid result", output: { ...builder, status: "failed (invalid or missing build result: Missing, unsafe, mismatched, or invalid successful build result.)", report: null, approvable: false }, reason: "The Builder did not publish a valid report" },
  { name: "running", output: { ...builder, status: "running", recoverable: true, report: null, approvable: false }, reason: "The Builder is still running" },
  { name: "unresolved", output: { ...builder, recoverable: true }, reason: "Builder completion or report retrieval is unconfirmed" },
  { name: "stale transport", output: { ...builder, transportUnavailable: true }, reason: "The connection failed while checking this Builder" },
  { name: "execution disabled", output: builder, execution: false, reason: "Remote execution is disabled" },
]) {
  test(`staged approval is disabled for ${scenario.name}`, async ({ page }) => {
    const { writes } = await workspace(page, scenario.output, scenario.execution)
    await expect(page.getByRole("button", { name: "Approve & implement", exact: true })).toBeDisabled()
    await expect(page.getByRole("button", { name: "Approve & implement", exact: true })).toHaveAccessibleDescription(new RegExp(scenario.reason))
    await expect(page.getByRole("region", { name: "Builder approval" })).toContainText(`Harness: ${scenario.output.status}`)
    expect(writes).toEqual([])
  })
}

for (const width of [1440, 390]) {
  test(`staged log-only plan requires a validated report and supports read-only recovery at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const logOnly = { ...builder, output: "Implementation plan: add the feature and verify it.", report: null, approvable: false }
    const { writes, errors } = await workspace(page, logOnly)
    const approval = page.getByRole("region", { name: "Builder approval" })
    const approve = approval.getByRole("button", { name: "Approve & implement", exact: true })
    const refresh = approval.getByRole("button", { name: "Refresh approval status", exact: true })
    await expect(approve).toBeDisabled()
    await expect(approval).toContainText("A plan in the logs is not enough")
    await expect(approval).not.toContainText("Review the report above")
    await expect(page.getByRole("region", { name: "Builder report", exact: true })).toHaveCount(0)

    // Reloading logs cannot turn a printed plan into a validated report.
    await refresh.click()
    await expect(page.getByRole("status")).toHaveText("Loaded first.md.out")
    await expect(approve).toBeDisabled()
    await page.route("**/api/files/first.md/run/log", route => route.fulfill({ status: 502, json: { error: "SSH unavailable" } }))
    await refresh.click()
    await expect(approval).toContainText("The connection failed")
    await expect(page.getByLabel("Run output", { exact: true })).toHaveText(logOnly.output)
    await expect(approve).toBeDisabled()

    await page.route("**/api/files/first.md/run/log", route => route.fulfill({ json: builder }))
    await refresh.click()
    await expect(page.getByRole("region", { name: "Builder report", exact: true })).toContainText(builder.report)
    await expect(approve).toBeEnabled()
    await expect(refresh).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expect(writes).toEqual([])
    expect(errors).toEqual([])
  })
}

test("staged running log-only plan becomes approvable only after successful report publication", async ({ page }) => {
  const logOnly = { ...builder, status: "running", recoverable: true, report: null, approvable: false, output: "Implementation plan: ready for review." }
  const { writes } = await workspace(page, logOnly)
  const approve = page.getByRole("button", { name: "Approve & implement", exact: true })
  await expect(approve).toBeDisabled()
  await expect(page.getByRole("region", { name: "Builder approval" })).toContainText("The Builder must finish its planning run")
  await page.route("**/api/runs/prior-harness", route => route.fulfill({ json: builder }))
  await expect(approve).toBeEnabled()
  await expect(page.getByRole("region", { name: "Builder report", exact: true })).toContainText(builder.report)
  expect(writes).toEqual([])
})

test("staged queue cancellation refreshes completed Builder eligibility without a reload", async ({ page }) => {
  const { writes } = await workspace(page, { ...builder, approvable: false })
  let queue = [savedBuild]
  await page.route("**/api/queued-builds", route => route.fulfill({ json: queue }))
  // Expose the queue through its regular poll, as on a restored workspace.
  const cancel = page.getByRole("button", { name: "Cancel queued build for first.md", exact: true })
  await expect(cancel).toBeVisible()
  const approve = page.getByRole("button", { name: "Approve & implement", exact: true })
  await expect(approve).toBeDisabled()
  await expect(page.getByRole("region", { name: "Builder approval" })).toContainText("Resolve queued revisions")
  await page.route("**/api/runs/prior-harness/queued-build", route => { queue = []; return route.fulfill({ json: {} }) })
  await page.route("**/api/files/first.md/run", route => route.fulfill({ json: builder }))
  await cancel.click()
  await expect(approve).toBeEnabled()
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/queued-build", method: "DELETE", body: {} }])
})

test("staged approval is absent for legacy, retained and integrator output", async ({ page }) => {
  const { writes } = await workspace(page)
  const approve = page.getByRole("button", { name: "Approve & implement", exact: true })
  await expect(approve).toHaveCount(0)
  await page.route("**/api/files/first.md/retained-runs", route => route.fulfill({ json: { runs: [{ id: builder.id, modified: 1 }], truncated: false } }))
  await page.route("**/api/files/first.md/retained-runs/prior-harness/log", route => route.fulfill({ json: builder }))
  await page.getByRole("button", { name: "Browse retained runs", exact: true }).click()
  await page.getByLabel("Retained runs for first.md (log updated)").selectOption(builder.id)
  await expect(page.getByRole("region", { name: "Builder report", exact: true })).toBeVisible()
  await expect(approve).toHaveCount(0)
  await page.getByRole("button", { name: "Return to associated output", exact: true }).click()
  await page.route("**/api/files/first.md/run/log", route => route.fulfill({ json: { ...builder, stage: "integrator" } }))
  await page.getByRole("button", { name: "Load nohup output", exact: true }).click()
  await expect(page.getByRole("region", { name: "Integrator report", exact: true })).toBeVisible()
  await expect(approve).toHaveCount(0)
  expect(writes).toEqual([])
})

test("staged approval errors keep the report and require explicit recovery before retry", async ({ page }) => {
  const { writes } = await workspace(page, builder)
  page.removeAllListeners("dialog")
  page.on("dialog", dialog => dialog.accept())
  const approve = page.getByRole("button", { name: "Approve & implement", exact: true })
  await page.route("**/api/runs/prior-harness/approve", route => route.fulfill({ status: 409, json: { error: "Builder is no longer the latest successful run" } }))
  await approve.click()
  await expect(page.getByRole("alert")).toContainText("Builder is no longer the latest successful run")
  await expect(page.getByRole("region", { name: "Builder report", exact: true })).toContainText(builder.report)
  await expect(approve).toBeDisabled()
  await expect(page.getByRole("status")).toContainText("Load nohup output")
  await page.route("**/api/files/first.md/run/log", route => route.fulfill({ status: 502, json: { error: "SSH unavailable" } }))
  await page.getByRole("button", { name: "Load nohup output", exact: true }).click()
  await expect(page.getByRole("alert")).toContainText("SSH unavailable")
  await expect(approve).toBeDisabled()
  await expect(page.getByRole("button", { name: "Use recommended & revise builder", exact: true })).toBeDisabled()
  await page.route("**/api/files/first.md/run/log", route => route.fulfill({ json: builder }))
  await page.getByRole("button", { name: "Load nohup output", exact: true }).click()
  await expect(approve).toBeEnabled()
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/approve", method: "POST", body: {} }])
})

test("staged recommendation preserves an unsent draft and cannot imply approval", async ({ page }) => {
  const { writes, dialogs } = await workspace(page, builder)
  const approve = page.getByRole("button", { name: "Approve & implement", exact: true })
  const feedback = page.getByLabel("Feedback to build session")
  await feedback.fill("Unsent revision request")
  await expect(approve).toBeDisabled()
  await page.route("**/api/runs/prior-harness/continue", route => route.fulfill({ json: { id: "recommendation-builder" } }))
  await page.route("**/api/runs/recommendation-builder", route => route.fulfill({ json: { ...builder, id: "recommendation-builder", report: "Recommended plan revision", output: "Recommended revision done" } }))
  await page.getByRole("button", { name: "Use recommended & revise builder", exact: true }).click()
  await expect(page.getByRole("region", { name: "Builder report", exact: true })).toContainText("Recommended plan revision")
  await expect(feedback).toHaveValue("Unsent revision request")
  await expect(approve).toBeDisabled()
  await feedback.fill("")
  await expect(approve).toBeEnabled()
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/continue", method: "POST", body: {} }])
  expect(dialogs).toEqual([])
})

test("staged late approval response cannot overwrite a newer associated run", async ({ page }) => {
  const { writes } = await workspace(page, builder)
  page.removeAllListeners("dialog")
  page.on("dialog", dialog => dialog.accept())
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route("**/api/runs/prior-harness/approve", async route => { await held; await route.fulfill({ json: { id: "older-integrator" } }) })
  await page.getByRole("button", { name: "Approve & implement", exact: true }).click()
  await expect.poll(() => writes.length).toBe(1)
  await page.route("**/api/files/first.md/run/log", route => route.fulfill({ json: { ...builder, id: "newest-run", stage: "integrator", approvable: false, report: "Newest implementation report", output: "Newest associated output" } }))
  await page.getByRole("button", { name: "Load nohup output", exact: true }).click()
  await expect(page.getByLabel("Run output", { exact: true })).toHaveText("Newest associated output")
  release()
  await expect(page.getByRole("button", { name: buttonName, exact: true })).toBeEnabled()
  await expect(page.getByLabel("Run output", { exact: true })).toHaveText("Newest associated output")
  await expect(page.getByRole("region", { name: "Integrator report", exact: true })).toContainText("Newest implementation report")
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/approve", method: "POST", body: {} }])
})

test("staged saved editor queue blocks approval and its new builder still needs explicit approval", async ({ page }) => {
  const { writes, dialogs } = await workspace(page, { ...builder, status: "running", recoverable: true, approvable: false, report: null })
  page.removeAllListeners("dialog")
  page.on("dialog", async dialog => { dialogs.push(dialog.message()); await dialog.accept() })
  await page.route("**/api/files/first.md", route => route.fulfill({ json: { name: "first.md", content: "Queued edited spec", revision: savedBuild.revision } }))
  let queue: (typeof savedBuild & { id?: string })[] = []
  await page.route("**/api/runs/prior-harness/queued-build", route => { queue = [savedBuild]; return route.fulfill({ json: savedBuild }) })
  await page.route("**/api/queued-builds", route => route.fulfill({ json: queue }))
  await page.getByRole("textbox", { name: "Edit first.md", exact: true }).fill("Queued edited spec")
  await page.getByRole("button", { name: "Save & run" }).click()
  await expect(page.getByRole("region", { name: "Saved build queue" })).toContainText(savedBuild.revision.slice(0, 12))
  await page.route("**/api/runs/prior-harness", route => route.fulfill({ json: builder }))
  const approve = page.getByRole("button", { name: "Approve & implement", exact: true })
  await expect(page.getByRole("region", { name: "Builder report", exact: true })).toContainText(builder.report)
  await expect(approve).toBeDisabled()
  const child = { ...builder, id: "queued-builder", report: "Plan for queued edited spec", output: "Queued builder complete" }
  await page.route("**/api/files/first.md/run", route => route.fulfill({ json: child }))
  queue = [{ ...savedBuild, status: "started", id: child.id }]
  await page.getByRole("button", { name: "Refresh saved build queue", exact: true }).click()
  await expect(page.getByRole("region", { name: "Builder report", exact: true })).toContainText(child.report)
  await expect(approve).toBeEnabled()
  expect(writes.filter(write => write.method === "POST")).toEqual([{ path: "/api/runs/prior-harness/queued-build", method: "POST", body: { name: "first.md", revision: savedBuild.revision, handoff_mode: "manual" } }])
  expect(dialogs).toHaveLength(1)
  expect(dialogs[0]).toContain("fresh builder run")
})

test("session PDF downloads selected logs in the workspace and standalone mobile window", async ({ page }) => {
  const { writes, errors } = await workspace(page, running)
  const download = page.waitForEvent("download")
  await page.getByRole("button", { name: "Download output PDF", exact: true }).click()
  const file = await download
  expect(file.suggestedFilename()).toBe("first.md-prior-harness-output.pdf")
  const content = (await readFile((await file.path())!)).toString("latin1")
  expect(content.startsWith("%PDF-")).toBe(true)
  expect(content).toContain("Original logs: use the recommended option?")
  expect(content).toContain("Harness status: running")
  expect(content).not.toContain("Saved first.md")
  await page.getByRole("tabpanel").getByRole("button", { name: /second\.md/ }).click()
  await expect(page.getByLabel("Run output")).toHaveText(second.output)
  const opened = page.waitForEvent("popup")
  await page.getByRole("button", { name: "Maximize output", exact: true }).click()
  const popup = await opened
  popup.on("pageerror", error => errors.push(error.message))
  await popup.setViewportSize({ width: 390, height: 844 })
  const detachedDownload = popup.waitForEvent("download")
  await popup.getByRole("button", { name: "Download output PDF", exact: true }).click()
  const detachedFile = await detachedDownload
  expect(detachedFile.suggestedFilename()).toBe("second.md-other-harness-output.pdf")
  const detachedContent = (await readFile((await detachedFile.path())!)).toString("latin1")
  expect(detachedContent).toContain(second.output)
  expect(detachedContent).not.toContain(running.output)
  expect(await popup.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await popup.close()
  expect(writes).toEqual([])
  expect(errors).toEqual([])
})

test("session PDF keeps the clicked snapshot while lazy loading and switching tabs", async ({ page }) => {
  const { writes, errors } = await workspace(page, running)
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  await page.route("**/assets/jspdf.es.min-*.js", async route => { await waiting; await route.continue() })
  const moduleRequest = page.waitForRequest("**/assets/jspdf.es.min-*.js")
  const download = page.waitForEvent("download")
  await page.getByRole("button", { name: "Download output PDF", exact: true }).click()
  await moduleRequest
  try {
    await expect(page.getByRole("button", { name: "Preparing PDF...", exact: true })).toBeDisabled()
    await page.getByRole("tabpanel").getByRole("button", { name: /second\.md/ }).click()
    await expect(page.getByLabel("Run output")).toHaveText(second.output)
  } finally { release() }
  const file = await download
  expect(file.suggestedFilename()).toBe("first.md-prior-harness-output.pdf")
  const content = (await readFile((await file.path())!)).toString("latin1")
  expect(content).toContain(running.output)
  expect(content).not.toContain(second.output)
  expect(writes).toEqual([])
  expect(errors).toEqual([])
})

test("session PDF handles missing output and allows retry after a download error", async ({ page }) => {
  const { writes, errors } = await workspace(page, null)
  const button = page.getByRole("button", { name: "Download output PDF", exact: true })
  await expect(button).toBeDisabled()
  await page.getByRole("tabpanel").getByRole("button", { name: /second\.md/ }).click()
  await expect(button).toBeEnabled()
  await page.evaluate(() => {
    const create = URL.createObjectURL
    URL.createObjectURL = () => { URL.createObjectURL = create; throw new Error("Download fixture failure") }
  })
  await button.click()
  await expect(page.getByRole("alert")).toContainText("PDF export failed: Download fixture failure")
  await expect(button).toBeEnabled()
  const download = page.waitForEvent("download")
  await button.click()
  expect((await download).suggestedFilename()).toBe("second.md-other-harness-output.pdf")
  await expect(page.getByText("PDF export failed:", { exact: false })).toHaveCount(0)
  expect(writes).toEqual([])
  expect(errors).toEqual([])
})

test("session PDF exports retained output rather than the associated spec run", async ({ page }) => {
  const { writes, errors } = await workspace(page)
  const historical = { ...completed, id: "retained-id", output: "Retained snapshot logs", truncated: true }
  await page.route("**/api/files/first.md/retained-runs", route => route.fulfill({ json: { runs: [{ id: historical.id, modified: 1 }], truncated: false } }))
  await page.route("**/api/files/first.md/retained-runs/retained-id/log", route => route.fulfill({ json: historical }))
  await page.getByRole("button", { name: "Browse retained runs", exact: true }).click()
  await page.getByLabel("Retained runs for first.md (log updated)").selectOption(historical.id)
  await expect(page.getByLabel("Run output")).toHaveText(historical.output)
  const retainedDownload = page.waitForEvent("download")
  await page.getByRole("button", { name: "Download output PDF", exact: true }).click()
  const retainedFile = await retainedDownload
  expect(retainedFile.suggestedFilename()).toBe("first.md-retained-id-output.pdf")
  const content = (await readFile((await retainedFile.path())!)).toString("latin1")
  expect(content).toContain(historical.output)
  expect(content).toContain("Older output was truncated")
  expect(content).not.toContain(completed.output)
  expect(writes).toEqual([])
  expect(errors).toEqual([])
})

test("integrator progress excludes advisory supervisor updates and clearing", async ({ page }) => {
  const integrator = "# Todos (Integrator)\n[\u2713] Implement\n[\u2022] Verify\n[ ] Document\n\n"
  const supervisor = "# Todos (Supervisor)\n[\u2713] Review plan\n[ ] Review integration\n\n"
  let current = { ...running, output: integrator + supervisor }
  const { writes, errors } = await workspace(page, current)
  await page.route("**/api/runs/prior-harness", route => route.fulfill({ json: current }))
  const section = page.getByRole("region", { name: "Build progress for first.md", exact: true })
  const bar = section.getByRole("progressbar")
  const implementation = section.getByRole("group", { name: "Integrator checklist", exact: true })
  const review = section.getByRole("group", { name: "Supervisor checklist", exact: true })
  await expect(bar).toHaveAttribute("aria-valuenow", "33")
  await expect(implementation.getByRole("checkbox")).toHaveCount(3)
  await expect(review.getByRole("checkbox")).toHaveCount(2)

  current = { ...current, output: current.output + integrator.replace("[\u2022]", "[\u2713]").replace("[ ]", "[\u2713]") }
  await expect(bar).toHaveAttribute("aria-valuenow", "100")
  await expect(implementation.getByRole("checkbox", { checked: true })).toHaveCount(3)
  await expect(review.getByRole("checkbox", { checked: true })).toHaveCount(1)
  const finalReview = supervisor.replace("[ ]", "[\u2713]")
  current = { ...current, output: current.output + finalReview.slice(0, -1) }
  await expect(bar).toHaveAttribute("aria-valuenow", "100")
  await expect(implementation.getByRole("checkbox", { checked: true })).toHaveCount(3)
  await expect(review.getByRole("checkbox")).toHaveCount(0)
  await expect(review).toContainText("Waiting for a complete supervisor task report")

  current = { ...current, output: current.output + "\n" }
  await expect(bar).toHaveAttribute("aria-valuenow", "100")
  await expect(section).toContainText("Build in progress.")
  current = { ...current, output: current.output + "# Todos (Supervisor)\n\n" }
  await expect(bar).toHaveAttribute("aria-valuenow", "100")
  await expect(implementation.getByRole("checkbox", { checked: true })).toHaveCount(3)
  await expect(review.getByRole("checkbox")).toHaveCount(0)
  current = { ...current, output: current.output + finalReview, status: "completed", recoverable: false }
  await expect(bar).toHaveAttribute("aria-valuenow", "100")
  await expect(section).toContainText("Build run completed.")
  await page.setViewportSize({ width: 390, height: 844 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect(writes).toEqual([])
  expect(errors).toEqual([])
})

test("live checklist follows snapshots, tab selection and standalone output without assuming completion", async ({ page }) => {
  test.setTimeout(60_000)
  const firstTasks = "# Todos\n[\u2713] Implement\n[\u2022] Verify\n[ ] Document\n\n"
  let current = { ...running, output: firstTasks }
  const { writes, errors } = await workspace(page, current)
  await page.route("**/api/runs/prior-harness", (route) => route.fulfill({ json: current }))
  const checklist = page.getByRole("list", { name: "Reported build checklist" })
  await expect(checklist.getByRole("checkbox", { name: "Implement: Completed", exact: true })).toBeChecked()
  await expect(checklist.getByRole("checkbox", { name: "Verify: In progress", exact: true })).not.toBeChecked()
  await expect(checklist.getByRole("checkbox", { name: "Document: Pending", exact: true })).not.toBeChecked()
  await expect(checklist.getByRole("checkbox").first()).toBeDisabled()
  expect(await checklist.locator(".task-checkbox").first().evaluate((node) => getComputedStyle(node).backgroundImage)).toContain("linear-gradient")
  await page.getByRole("tabpanel").getByRole("button", { name: /second\.md/ }).click()
  await expect(checklist).toHaveCount(0)
  await page.getByRole("navigation", { name: "Editor tabs" }).getByRole("button", { name: /^first\.md/ }).click()
  await expect(checklist.getByRole("checkbox")).toHaveCount(3)
  const opened = page.waitForEvent("popup")
  await page.getByRole("button", { name: "Maximize output", exact: true }).click()
  const popup = await opened
  popup.on("pageerror", (error) => errors.push(error.message))
  await popup.setViewportSize({ width: 390, height: 844 })
  const detached = popup.getByRole("list", { name: "Reported build checklist" })
  await expect(detached.getByRole("checkbox")).toHaveCount(3)
  // A partially streamed plan is unknown until its terminating blank line arrives.
  const revision = "# Todos\n[ ] Implement\n[\u2713] Verify\n[\u00d7] Document\n"
  current = { ...current, output: firstTasks + revision }
  await expect(detached).toHaveCount(0)
  current = { ...current, output: current.output + "\n" }
  await expect(detached.getByRole("checkbox", { name: "Implement: Pending", exact: true })).not.toBeChecked()
  await expect(detached.getByRole("checkbox", { name: "Verify: Completed", exact: true })).toBeChecked()
  await expect(detached.getByRole("checkbox", { name: "Document: Cancelled", exact: true })).not.toBeChecked()
  expect(await popup.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await popup.emulateMedia({ forcedColors: "active" })
  await expect(detached.getByRole("checkbox").first()).toHaveCSS("border-top-style", "solid")
  current = { ...current, truncated: true }
  await expect(detached).toHaveCount(0)
  current = { ...current, truncated: false, status: "completed", recoverable: false }
  await expect(popup.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "33")
  await expect(detached.getByRole("checkbox", { name: "Implement: Pending", exact: true })).not.toBeChecked()
  await popup.close()
  await expect(checklist.getByRole("checkbox")).toHaveCount(3)
  expect(writes).toEqual([])
  expect(errors).toEqual([])
})

for (const width of [1440, 390]) {
  test(`standalone output keeps live feedback, recall and controls at ${width}px`, async ({ page }) => {
    const { writes, errors } = await workspace(page, running)
    let current = running
    await page.route("**/api/runs/prior-harness", (route) => route.fulfill({ json: current }))
    await page.route("**/api/runs/prior-harness/continue", (route) => route.fulfill({ json: { id: "window-child" } }))
    await page.route("**/api/runs/window-child", (route) => route.fulfill({ json: { ...completed, id: "window-child", output: "Follow-up finished in standalone window" } }))
    const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
    const message = "  Keep the exact draft.\nAnd this line."
    await feedback.fill(message)
    await page.getByLabel("Follow output").uncheck()
    const opened = page.waitForEvent("popup")
    await page.getByRole("button", { name: "Maximize output", exact: true }).click()
    const popup = await opened
    popup.on("pageerror", (error) => errors.push(error.message))
    await popup.setViewportSize({ width, height: 900 })
    await expect(popup).toHaveTitle("Output & logs | Spec")
    await expect(page.getByLabel("Run output")).toHaveCount(0)
    await expect(popup.getByLabel("Run output")).toHaveText(running.output)
    await expect(popup.getByRole("region", { name: "Spec editing pane" })).toHaveCount(0)
    await expect(popup.getByRole("button", { name: "Stop run", exact: true })).toBeVisible()
    await expect(popup.getByLabel("Follow output")).not.toBeChecked()
    const remoteFeedback = popup.getByRole("textbox", { name: "Feedback to build session" })
    await expect(remoteFeedback).toHaveValue(message)
    await expect(popup.locator(".output-window-content")).toHaveCSS("height", "900px")
    expect(await popup.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await remoteFeedback.press("Enter")
    await expect(popup.getByRole("region", { name: "Queued follow-ups" })).toContainText(message)
    expect(writes).toEqual([])
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    current = { ...completed, output: "Parent successfully finalized" }
    await expect(popup.getByLabel("Run output")).toHaveText(current.output)
    await expect(popup.getByRole("region", { name: "Queued follow-ups" })).toContainText("Delivery is paused")
    expect(writes).toEqual([])
    await page.getByRole("button", { name: "Back to workspace" }).click()
    await expect(popup.getByLabel("Run output")).toHaveText("Follow-up finished in standalone window")
    await remoteFeedback.press("ArrowUp")
    await expect(remoteFeedback).toHaveValue(message)
    await popup.getByRole("button", { name: "Feature review", exact: true }).click()
    await expect(page.getByRole("dialog", { name: "Feature review", exact: true })).toBeVisible()
    await page.getByRole("button", { name: "Close feature review" }).click()
    await expect(popup.getByRole("button", { name: "Feature review", exact: true })).toBeFocused()
    await popup.getByRole("button", { name: "Restore output", exact: true }).click().catch((error) => {
      // Restoring intentionally closes this page before the click can finish reporting.
      if (!popup.isClosed()) throw error
    })
    await expect.poll(() => popup.isClosed()).toBe(true)
    await expect(feedback).toHaveValue(message)
    await expect(page.getByLabel("Run output")).toHaveText("Follow-up finished in standalone window")
    await expect(page.getByRole("button", { name: "Maximize output", exact: true })).toBeFocused()
    expect(writes).toEqual([{ path: "/api/runs/prior-harness/continue", method: "POST", body: { message } }])
    expect(errors).toEqual([])
  })
}

test("closing or reloading standalone output restores the same draft and current file", async ({ page }) => {
  const { writes, errors } = await workspace(page)
  for (const reload of [false, true]) {
    const opened = page.waitForEvent("popup")
    await page.getByRole("button", { name: "Maximize output", exact: true }).click()
    const popup = await opened
    await expect(popup.getByRole("button", { name: "Restore output", exact: true })).toBeVisible()
    await page.getByRole("tabpanel").getByRole("button", { name: /second\.md/ }).click()
    await expect(popup.getByLabel("Run output")).toHaveText(second.output)
    await popup.getByRole("textbox", { name: "Feedback to build session" }).fill("Still an unsent draft")
    if (reload) {
      // The window contains a live portal, not another workspace; reload restores it to its owner.
      await popup.reload().catch(() => { /* Restoration can close the page during navigation. */ })
    } else await popup.close()
    await expect.poll(() => popup.isClosed()).toBe(true)
    await expect(page.getByRole("textbox", { name: "Feedback to build session" })).toHaveValue("Still an unsent draft")
    await expect(page.getByLabel("Run output")).toHaveText(second.output)
  }
  expect(writes).toEqual([])
  expect(errors).toEqual([])
})

test("blocked output popup leaves the inline panel and draft usable", async ({ page }) => {
  const { writes, errors } = await workspace(page)
  const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
  await feedback.fill("Do not lose this")
  await page.evaluate(() => { window.open = () => null })
  await page.getByRole("button", { name: "Maximize output", exact: true }).click()
  await expect(page.getByRole("alert")).toContainText("Allow popups")
  await expect(page.getByLabel("Run output")).toHaveText(completed.output)
  await expect(feedback).toHaveValue("Do not lose this")
  expect(writes).toEqual([])
  expect(errors).toEqual([])
})

test("standalone errors retain drafts, parent restore works, and workspace reload closes the child", async ({ page }) => {
  const { writes, errors } = await workspace(page)
  await page.route("**/api/runs/prior-harness/continue", (route) => route.fulfill({ status: 409, json: { error: "Continuation unavailable" } }))
  const opened = page.waitForEvent("popup")
  await page.getByRole("button", { name: "Maximize output", exact: true }).click()
  const popup = await opened
  const feedback = popup.getByRole("textbox", { name: "Feedback to build session" })
  await feedback.fill("Keep after failure")
  await feedback.press("Enter")
  await expect(popup.getByRole("alert")).toContainText("Continuation unavailable")
  await expect(feedback).toHaveValue("Keep after failure")
  await page.getByRole("button", { name: "Restore output here", exact: true }).click()
  await expect.poll(() => popup.isClosed()).toBe(true)
  await expect(page.getByRole("textbox", { name: "Feedback to build session" })).toHaveValue("Keep after failure")
  const reopened = page.waitForEvent("popup")
  await page.getByRole("button", { name: "Maximize output", exact: true }).click()
  const child = await reopened
  await expect(child.getByLabel("Run output")).toHaveText(completed.output)
  await page.reload()
  await expect.poll(() => child.isClosed()).toBe(true)
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/continue", method: "POST", body: { message: "Keep after failure" } }])
  expect(errors).toEqual([])
})

for (const scenario of [
  { name: "active", output: { ...completed, status: "running", recoverable: true } },
  { name: "failed", output: { ...completed, status: "failed (exit status: 7)" } },
  { name: "unconfirmed completion", output: { ...completed, recoverable: true } },
  { name: "repository save", output: { ...completed, continuable: false } },
  { name: "absent continuable flag", output: { ...completed, continuable: undefined } },
  { name: "execution disabled", output: completed, execution: false },
]) {
  test(`continuation stays visible but disabled: ${scenario.name}`, async ({ page }) => {
    const { writes } = await workspace(page, scenario.output, scenario.execution)
    const button = page.getByRole("button", { name: buttonName })
    await expect(button).toBeVisible()
    await expect(button).toBeDisabled()
    const send = page.getByRole("button", { name: scenario.output.status === "running" ? "Queue follow-up" : "Send & continue" })
    if (scenario.output.continuable === true) await expect(send).toBeDisabled()
    else await expect(send).toBeHidden()
    expect(writes).toEqual([])
  })
}

test("continuation is hidden without output", async ({ page }) => {
  await workspace(page, null)
  await expect(page.getByRole("button", { name: buttonName })).toBeHidden()
})

test("continuation submits only the prior ID, locks competing writes, and polls without touching unsaved edits", async ({ page }) => {
  const { writes, dialogs, errors } = await workspace(page)
  const editor = page.getByRole("textbox", { name: "Edit first.md" })
  await editor.fill("Unsaved buffer, never upload this")
  await page.getByLabel("Follow output").uncheck()
  const button = page.getByRole("button", { name: buttonName })
  await expect(button).toBeEnabled()
  await expect(button).toHaveAttribute("title", /same stage and session.*Automatic tool approval.*provider costs.*Does not save or upload/)
  await expect(page.getByRole("button", { name: "Save repo changes" })).toBeEnabled()
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route("**/api/runs/prior-harness/continue", async (route) => {
    await held
    await route.fulfill({ json: { id: "continued-harness" } })
  })
  let releasePoll!: () => void
  const heldPoll = new Promise<void>((resolve) => { releasePoll = resolve })
  let polls = 0
  await page.route("**/api/runs/continued-harness", async (route) => {
    await heldPoll
    await route.fulfill({ json: { ...completed, id: "continued-harness", ...(++polls === 1 ? { status: "running", recoverable: true, output: "Continuing the original session" } : { output: "Recommendation completed" }) } })
  })
  // Same-tick clicks exercise the synchronous guard, not just disabled rendering.
  await button.evaluate((element: HTMLButtonElement) => { element.click(); element.click() })
  await expect(button).toBeDisabled()
  await expect(page.getByRole("status")).toContainText("Submitting recommendation for first.md")
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled()
  await expect(page.getByRole("button", { name: "Save & run" })).toBeDisabled()
  await expect(page.getByRole("button", { name: "Save repo changes" })).toBeDisabled()
  await editor.press("Control+s")
  await editor.fill("Edited again while submitting")
  // Isolate continuation writes while the focused-window autosave is paused.
  await page.evaluate(() => window.dispatchEvent(new Event("blur")))
  await expect(page.getByLabel("Run output")).toHaveText(completed.output)
  const polled = page.waitForRequest("**/api/runs/continued-harness")
  release()
  await polled
  await expect(page.getByLabel("Run output")).toHaveText("Starting...")
  await expect(page.getByLabel("Follow output")).toBeChecked()
  await expect(button).toBeDisabled()
  releasePoll()
  await expect(page.getByLabel("Run output")).toHaveText("Continuing the original session")
  await expect(page.getByLabel("Run output")).toHaveText("Recommendation completed")
  await expect(button).toBeEnabled()
  await expect(editor).toHaveValue("Edited again while submitting")
  await expect(page.getByRole("region", { name: "Spec editing pane" }).getByText("Unsaved", { exact: true })).toBeVisible()
  await expect(page.getByRole("status")).toContainText("Recommended choice submitted to the same session for first.md")
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/continue", method: "POST", body: {} }])
  expect(dialogs).toEqual([])
  expect(errors).toEqual([])
  expect(polls).toBe(2)
})

test("legacy metadata errors retain logs and edits and allow retry", async ({ page }) => {
  const { writes, dialogs } = await workspace(page)
  const editor = page.getByRole("textbox", { name: "Edit first.md" })
  await editor.fill("Unsaved legacy buffer")
  await page.getByLabel("Follow output").uncheck()
  await page.route("**/api/runs/prior-harness/continue", (route) => route.fulfill({ status: 409, json: { error: "Legacy build session metadata is missing; cannot continue the prior session." } }))
  const button = page.getByRole("button", { name: buttonName })
  await button.click()
  await expect(page.getByRole("alert")).toContainText("Legacy build session metadata is missing")
  await expect(page.getByLabel("Run output")).toHaveText(completed.output)
  await expect(editor).toHaveValue("Unsaved legacy buffer")
  await expect(page.getByLabel("Follow output")).not.toBeChecked()
  await expect(button).toBeEnabled()
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled()
  await expect(page.getByRole("button", { name: "Save & run" })).toBeEnabled()
  await expect(page.getByRole("button", { name: "Save repo changes" })).toBeEnabled()
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/continue", method: "POST", body: {} }])
  expect(dialogs).toEqual([])
})

test("switching tabs during submission keeps the continuation attached to its original file", async ({ page }) => {
  const { writes, errors } = await workspace(page)
  await page.getByRole("textbox", { name: "Edit first.md" }).fill("Unsaved first tab")
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route("**/api/runs/prior-harness/continue", async (route) => {
    await held
    await route.fulfill({ json: { id: "background-harness" } })
  })
  await page.route("**/api/runs/background-harness", (route) => route.fulfill({ json: { ...completed, id: "background-harness", output: "First tab continued in background" } }))
  await page.getByRole("button", { name: buttonName }).click()
  await page.getByRole("tabpanel").getByRole("button", { name: /second\.md/ }).click()
  await page.getByRole("textbox", { name: "Edit second.md" }).fill("Unsaved second tab")
  await expect(page.getByLabel("Run output")).toHaveText(second.output)
  await expect(page.getByRole("button", { name: buttonName })).toBeDisabled()
  await expect(page.getByRole("button", { name: "Save & run" })).toBeDisabled()
  const polled = page.waitForResponse("**/api/runs/background-harness")
  release()
  await polled
  await expect(page.getByRole("status")).toContainText("same session for first.md")
  await expect(page.getByLabel("Run output")).toHaveText(second.output)
  await expect(page.getByRole("textbox", { name: "Edit second.md" })).toHaveValue("Unsaved second tab")
  await page.getByRole("navigation", { name: "Editor tabs" }).getByRole("button", { name: /^first\.md/ }).click()
  await expect(page.getByLabel("Run output")).toHaveText("First tab continued in background")
  await expect(page.getByRole("textbox", { name: "Edit first.md" })).toHaveValue("Unsaved first tab")
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/continue", method: "POST", body: {} }])
  expect(errors).toEqual([])
})

test("output controls wrap without horizontal scrolling on mobile", async ({ page }) => {
  await workspace(page, { ...completed, status: "running", recoverable: true })
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 })
    const button = page.getByRole("button", { name: buttonName })
    await button.scrollIntoViewIfNeeded()
    await expect(button).toBeVisible()
    await expect(page.getByRole("button", { name: "Stop run" })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    const bounds = await button.boundingBox()
    expect(bounds!.x).toBeGreaterThanOrEqual(0)
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width)
    const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
    await feedback.scrollIntoViewIfNeeded()
    await expect(feedback).toBeVisible()
    const feedbackBounds = await feedback.boundingBox()
    expect(feedbackBounds!.x + feedbackBounds!.width).toBeLessThanOrEqual(width)
  }
})

test("feedback stays scoped to its run, locks duplicate submissions, and never saves editor changes", async ({ page }) => {
  const { writes, dialogs, errors } = await workspace(page)
  await page.getByRole("textbox", { name: "Edit first.md" }).fill("Unsaved spec")
  const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
  const send = page.getByRole("button", { name: "Send & continue" })
  await expect(send).toBeDisabled()
  const message = "  Use the smaller option.\nKeep the existing API.\n"
  await feedback.fill(message)
  await feedback.press("Control+Enter")
  expect(dialogs).toEqual([])
  expect(writes).toEqual([])
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route("**/api/runs/prior-harness/continue", async (route) => {
    await held
    await route.fulfill({ json: { id: "feedback-harness" } })
  })
  await page.route("**/api/runs/feedback-harness", (route) => route.fulfill({ json: { ...completed, id: "feedback-harness", output: "Feedback applied" } }))
  await send.evaluate((element: HTMLButtonElement) => { element.click(); element.click() })
  await expect(send).toBeDisabled()
  await expect(page.getByLabel("Run output")).toHaveText(completed.output)
  await page.getByRole("tabpanel").getByRole("button", { name: /second\.md/ }).click()
  await expect(feedback).toHaveValue("")
  const polled = page.waitForResponse("**/api/runs/feedback-harness")
  release()
  await polled
  await expect(page.getByLabel("Run output")).toHaveText(second.output)
  await feedback.fill("Second session draft")
  await page.getByRole("navigation", { name: "Editor tabs" }).getByRole("button", { name: /^first\.md/ }).click()
  await expect(page.getByLabel("Run output")).toHaveText("Feedback applied")
  await expect(feedback).toHaveValue("")
  await expect(page.getByRole("textbox", { name: "Edit first.md" })).toHaveValue("Unsaved spec")
  await feedback.press("ArrowUp")
  await expect(feedback).toHaveValue(message)
  await page.getByRole("navigation", { name: "Editor tabs" }).getByRole("button", { name: /^second\.md/ }).click()
  await expect(feedback).toHaveValue("Second session draft")
  await feedback.fill("")
  await feedback.press("ArrowUp")
  await expect(feedback).toHaveValue("")
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/continue", method: "POST", body: { message } }])
  expect(errors).toEqual([])
})

test("autosaving the sheet does not interrupt typing a follow-up", async ({ page }) => {
  const { writes } = await workspace(page)
  await page.clock.install()
  await page.clock.pauseAt(new Date(Date.now() + 1000))
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route("**/api/files/first.md", async (route) => {
    await held
    await route.fulfill({ json: { name: "first.md", content: "Autosaved spec", revision: "revision-2" } })
  })
  await page.route("**/api/runs/prior-harness/continue", (route) => route.fulfill({ json: { id: "after-autosave" } }))
  await page.route("**/api/runs/after-autosave", (route) => route.fulfill({ json: { ...completed, id: "after-autosave", output: "Follow-up applied" } }))
  await page.getByRole("textbox", { name: "Edit first.md" }).fill("Autosaved spec")
  const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
  await feedback.fill("Please ")
  await page.clock.runFor(500)
  try {
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled()
    await expect(feedback).toBeEnabled()
    await expect(feedback).toBeFocused()
    await page.keyboard.type("continue")
    await expect(feedback).toHaveValue("Please continue")
  } finally { release() }
  await expect(page.getByRole("button", { name: "Send & continue" })).toBeEnabled()
  await feedback.press("Enter")
  await expect(page.getByLabel("Run output")).toHaveText("Follow-up applied")
  expect(writes).toEqual([
    { path: "/api/files/first.md", method: "PUT", body: { content: "Autosaved spec", revision: "revision-1" } },
    { path: "/api/runs/prior-harness/continue", method: "POST", body: { message: "Please continue" } },
  ])
})

test("queued Enter guards duplicates, dispatches the original background run, and preserves an identical new draft on its child", async ({ page }) => {
  await page.clock.install()
  await page.clock.pauseAt(new Date(Date.now() + 1000))
  const { writes, dialogs, errors } = await workspace(page, running)
  const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
  const queue = page.getByRole("region", { name: "Queued follow-ups" })
  const message = "  Apply the smaller change.\nKeep the API unchanged.\n"
  await feedback.fill(message)
  await expect(page.getByRole("button", { name: "Queue follow-up", exact: true })).toBeEnabled()
  await feedback.evaluate((element) => {
    for (let index = 0; index < 2; index++) element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }))
  })
  await expect(queue.locator("pre")).toHaveCount(1)
  await expect(queue.locator("pre")).toHaveJSProperty("textContent", message)
  await expect(feedback).toHaveValue("")
  // Recalling queued feedback creates a new draft without submitting it.
  await feedback.press("ArrowUp")
  await expect(feedback).toHaveValue(message)
  await feedback.press("Enter")
  await expect(feedback).toHaveValue(message)
  await expect(page.getByRole("button", { name: "Queue follow-up", exact: true })).toBeDisabled()
  await expect(queue.locator("pre")).toHaveJSProperty("textContent", message)
  expect(writes).toEqual([])

  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route("**/api/runs/prior-harness/continue", async (route) => {
    await held
    await route.fulfill({ json: { id: "queued-child" } })
  })
  await page.route("**/api/runs/queued-child", (route) => route.fulfill({ json: { ...completed, id: "queued-child", output: "Background follow-up completed" } }))
  await page.route("**/api/runs/queued-child/continue", (route) => route.fulfill({ json: { id: "queued-grandchild" } }))
  await page.route("**/api/runs/queued-grandchild", (route) => route.fulfill({ json: { ...completed, id: "queued-grandchild", output: "Preserved draft applied" } }))
  await page.getByRole("tabpanel").getByRole("button", { name: /second\.md/ }).click()
  await expect(page.getByLabel("Run output")).toHaveText(second.output)
  await feedback.fill("Independent second-file draft")
  await page.route("**/api/runs/prior-harness", (route) => route.fulfill({ json: completed }))
  const submitted = page.waitForRequest("**/api/runs/prior-harness/continue")
  try {
    await page.clock.runFor(650)
    await submitted
    await expect(page.getByRole("status")).toContainText("Submitting feedback for first.md")
    await expect(page.getByLabel("Run output")).toHaveText(second.output)
    expect(writes).toEqual([{ path: "/api/runs/prior-harness/continue", method: "POST", body: { message } }])
  } finally { release() }
  await expect(page.getByRole("status")).toContainText("Feedback submitted to the same session for first.md")
  await expect(queue).toBeHidden()
  await expect(page.getByLabel("Run output")).toHaveText(second.output)
  await expect(feedback).toHaveValue("Independent second-file draft")
  await page.getByRole("navigation", { name: "Editor tabs" }).getByRole("button", { name: /^first\.md/ }).click()
  await expect(page.getByLabel("Run output")).toHaveText("Background follow-up completed")
  await expect(feedback).toHaveValue(message)
  await feedback.press("Enter")
  await expect(page.getByLabel("Run output")).toHaveText("Preserved draft applied")
  expect(writes).toEqual([
    { path: "/api/runs/prior-harness/continue", method: "POST", body: { message } },
    { path: "/api/runs/queued-child/continue", method: "POST", body: { message } },
  ])
  expect(dialogs).toEqual([])
  expect(errors).toEqual([])
})

test("queued feedback waits through unavailable transport and recoverable completion until completion is confirmed", async ({ page }) => {
  await page.clock.install()
  await page.clock.pauseAt(new Date(Date.now() + 1000))
  const { writes } = await workspace(page, running)
  const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
  const queue = page.getByRole("region", { name: "Queued follow-ups" })
  await feedback.fill("Send only after confirmation")
  await feedback.press("Enter")
  let current: Output | null = null
  await page.route("**/api/runs/prior-harness", (route) => current
    ? route.fulfill({ json: current })
    : route.fulfill({ status: 503, json: { error: "Status probe unavailable" } }))
  await page.route("**/api/runs/prior-harness/continue", (route) => route.fulfill({ json: { id: "confirmed-child" } }))
  await page.route("**/api/runs/confirmed-child", (route) => route.fulfill({ json: { ...completed, id: "confirmed-child", output: "Confirmed follow-up completed" } }))
  await page.clock.runFor(650)
  await expect(page.getByRole("alert")).toContainText("Status probe unavailable")
  await expect(page.getByRole("region", { name: "Output and logs pane" }).locator(".badge")).toHaveText("running (connection unavailable)")
  expect(writes).toEqual([])

  for (const state of [
    { ...running, status: "unavailable (remote disconnected)", output: "Do not replace cached logs" },
    { ...completed, recoverable: true, output: "Process exited, completion not confirmed" },
    { ...completed, transportUnavailable: true, output: "Cached completion with unavailable transport" },
  ]) {
    current = state
    await page.clock.runFor(2500)
    await expect(page.getByRole("region", { name: "Output and logs pane" }).locator(".badge")).toHaveText("transportUnavailable" in state && state.transportUnavailable ? "completed (connection unavailable)" : state.status)
    await expect(queue).toContainText("Waiting to send to the same session")
    await expect(page.getByLabel("Run output")).toHaveText(state.status.startsWith("unavailable") ? running.output : state.output)
    expect(writes).toEqual([])
  }

  await page.route("**/api/files/first.md/run/log", (route) => route.fulfill({ json: completed }))
  await page.getByRole("button", { name: "Load nohup output" }).click()
  await expect(page.getByLabel("Run output")).toHaveText("Confirmed follow-up completed")
  await expect(queue).toBeHidden()
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/continue", method: "POST", body: { message: "Send only after confirmation" } }])
})

for (const scenario of [
  { name: "failed", output: { ...completed, status: "failed (exit status: 7)" } },
  { name: "stopped", output: { ...completed, status: "stopped" } },
  { name: "replaced", output: { ...completed, id: "replacement-harness" } },
]) {
  test(`queued feedback stays paused after its parent is ${scenario.name}`, async ({ page }) => {
    await page.clock.install()
    await page.clock.pauseAt(new Date(Date.now() + 1000))
    const { writes } = await workspace(page, running)
    const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
    const queue = page.getByRole("region", { name: "Queued follow-ups" })
    await feedback.fill("Never resume this parent automatically")
    await feedback.press("Enter")
    let current = scenario.output
    await page.route("**/api/files/first.md/run/log", (route) => route.fulfill({ json: current }))
    await page.getByRole("button", { name: "Load nohup output" }).click()
    await expect(queue).toContainText("The original run changed or did not complete successfully. Feedback was not sent.")
    await expect(queue.locator("pre")).toHaveText("Never resume this parent automatically")
    expect(writes).toEqual([])

    // Even a later successful read of the original parent must not unpause delivery.
    current = completed
    await page.getByRole("button", { name: "Load nohup output" }).click()
    await expect(page.getByRole("status")).toContainText("Loaded first.md.out")
    await page.clock.runFor(10_000)
    await expect(queue).toContainText("Feedback was not sent.")
    await expect(page.getByRole("button", { name: "Send & continue" })).toBeDisabled()
    expect(writes).toEqual([])
  })
}

test("queued delivery errors retain the message and new draft without automatic retries", async ({ page }) => {
  await page.clock.install()
  await page.clock.pauseAt(new Date(Date.now() + 1000))
  const { writes } = await workspace(page, running)
  const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
  const queue = page.getByRole("region", { name: "Queued follow-ups" })
  const message = "  Do not retry an ambiguous delivery.\n"
  await feedback.fill(message)
  await feedback.press("Enter")
  await feedback.fill("Keep this newer draft")
  await page.route("**/api/runs/prior-harness/continue", (route) => route.fulfill({ status: 503, json: { error: "Delivery result unavailable" } }))
  await page.route("**/api/files/first.md/run/log", (route) => route.fulfill({ json: completed }))
  await page.getByRole("button", { name: "Load nohup output" }).click()
  await expect(page.getByRole("alert")).toContainText("Delivery result unavailable")
  await expect(queue).toContainText("Delivery failed or is unconfirmed.")
  await expect(queue).toContainText("automatic retry is disabled")
  await expect(queue.locator("pre")).toHaveJSProperty("textContent", message)
  await expect(feedback).toHaveValue("Keep this newer draft")
  await expect(page.getByLabel("Run output")).toHaveText(completed.output)
  await feedback.press("Enter")
  await page.getByRole("button", { name: "Load nohup output" }).click()
  await expect(page.getByRole("status")).toContainText("Loaded first.md.out")
  await page.clock.runFor(10_000)
  await expect(queue).toContainText("automatic retry is disabled")
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/continue", method: "POST", body: { message } }])
})

test("Stop run pauses queued feedback before cancellation settles even if the parent completes and cancellation fails", async ({ page }) => {
  await page.clock.install()
  await page.clock.pauseAt(new Date(Date.now() + 1000))
  const { writes } = await workspace(page, running)
  const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
  const queue = page.getByRole("region", { name: "Queued follow-ups" })
  await feedback.fill("Do not restart after Stop")
  await feedback.press("Enter")
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route("**/api/runs/prior-harness/cancel", async (route) => {
    await held
    await route.fulfill({ status: 503, json: { error: "Cancellation unavailable" } })
  })
  await page.route("**/api/files/first.md/run/log", (route) => route.fulfill({ json: completed }))
  const canceled = page.waitForRequest("**/api/runs/prior-harness/cancel")
  try {
    await page.getByRole("button", { name: "Stop run", exact: true }).click()
    await canceled
    await expect(queue).toContainText("Stop requested. Queued feedback will not resume this run.")
    await page.getByRole("button", { name: "Load nohup output" }).click()
    await expect(page.getByRole("button", { name: "Stop run", exact: true })).toBeHidden()
    await expect(queue).toContainText("Stop requested.")
    expect(writes).toEqual([{ path: "/api/runs/prior-harness/cancel", method: "POST", body: {} }])
  } finally { release() }
  await expect(page.getByRole("alert")).toContainText("Cancellation unavailable")
  await page.clock.runFor(10_000)
  await expect(queue.locator("pre")).toHaveText("Do not restart after Stop")
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/cancel", method: "POST", body: {} }])
})

test("Stop without a queue blocks same-tick and subsequent queued Enter while cancellation is pending", async ({ page }) => {
  await page.clock.install()
  await page.clock.pauseAt(new Date(Date.now() + 1000))
  const { writes, errors } = await workspace(page, running)
  const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
  const queue = page.getByRole("region", { name: "Queued follow-ups" })
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route("**/api/runs/prior-harness/cancel", async (route) => {
    await held
    await route.fulfill({ json: { ok: true } })
  })
  await feedback.fill("Do not queue after Stop")
  await expect(queue).toBeHidden()
  const canceled = page.waitForRequest("**/api/runs/prior-harness/cancel")
  const settled = page.waitForResponse("**/api/runs/prior-harness/cancel")
  try {
    await page.getByRole("button", { name: "Stop run", exact: true }).evaluate((button: HTMLButtonElement) => {
      button.click()
      document.querySelector<HTMLTextAreaElement>("#build-feedback")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }))
    })
    await canceled
    await expect(queue).toBeHidden()
    await expect(feedback).toHaveValue("Do not queue after Stop")
    await feedback.fill("New draft while cancellation is pending")
    await feedback.press("Enter")
    await expect(page.getByRole("button", { name: "Queue follow-up", exact: true })).toBeDisabled()
    await expect(queue).toBeHidden()
    await expect(feedback).toHaveValue("New draft while cancellation is pending")
    expect(writes).toEqual([{ path: "/api/runs/prior-harness/cancel", method: "POST", body: {} }])

    await page.route("**/api/runs/prior-harness", (route) => route.fulfill({ json: completed }))
    await page.clock.runFor(650)
    await expect(page.getByRole("button", { name: "Stop run", exact: true })).toBeHidden()
    await expect(page.getByRole("button", { name: "Send & continue" })).toBeVisible()
    await expect(queue).toBeHidden()
    expect(writes).toEqual([{ path: "/api/runs/prior-harness/cancel", method: "POST", body: {} }])
  } finally { release() }
  await settled
  await page.clock.runFor(10_000)
  await expect(queue).toBeHidden()
  await expect(feedback).toHaveValue("New draft while cancellation is pending")
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/cancel", method: "POST", body: {} }])
  expect(errors).toEqual([])
})

test("canceling queued feedback clears the unload warning and permits a replacement without sending canceled messages", async ({ page }) => {
  await page.clock.install()
  await page.clock.pauseAt(new Date(Date.now() + 1000))
  const { writes } = await workspace(page, running)
  const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
  const queue = page.getByRole("region", { name: "Queued follow-ups" })
  for (const message of ["Cancel the original", "Cancel its replacement too"]) {
    expect(await page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })))).toBe(false)
    await feedback.fill(message)
    await feedback.press("Enter")
    await expect(queue.locator("pre")).toHaveText(message)
    expect(await page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })))).toBe(true)
    await feedback.fill("Unsubmitted draft survives cancellation")
    await page.getByRole("button", { name: "Cancel queued follow-up for first.md", exact: true }).click()
    await expect(queue).toBeHidden()
    await expect(feedback).toHaveValue("Unsubmitted draft survives cancellation")
    await expect(page.getByRole("button", { name: "Queue follow-up", exact: true })).toBeEnabled()
  }
  expect(await page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })))).toBe(false)
  await page.route("**/api/runs/prior-harness", (route) => route.fulfill({ json: completed }))
  await page.clock.runFor(650)
  await expect(page.getByRole("button", { name: "Send & continue" })).toBeEnabled()
  expect(writes).toEqual([])
})

test("Enter during a held autosave queues locally and dispatches after saving without consuming the newer draft", async ({ page }) => {
  await page.clock.install()
  await page.clock.pauseAt(new Date(Date.now() + 1000))
  const { writes } = await workspace(page)
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route("**/api/files/first.md", async (route) => {
    await held
    await route.fulfill({ json: { name: "first.md", content: "Autosaved before queued feedback", revision: "revision-2" } })
  })
  await page.route("**/api/runs/prior-harness/continue", (route) => route.fulfill({ json: { id: "autosave-queued-child" } }))
  await page.route("**/api/runs/autosave-queued-child", (route) => route.fulfill({ json: { ...completed, id: "autosave-queued-child", output: "Queued after autosave" } }))
  const editor = page.getByRole("textbox", { name: "Edit first.md" })
  const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
  const queue = page.getByRole("region", { name: "Queued follow-ups" })
  await editor.fill("Autosaved before queued feedback")
  await feedback.fill("Submit when autosave finishes")
  const saving = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/files/first.md" && request.method() === "PUT")
  try {
    await page.clock.runFor(500)
    await saving
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled()
    await expect(feedback).toBeEnabled()
    await feedback.press("Enter")
    await expect(queue.locator("pre")).toHaveText("Submit when autosave finishes")
    await expect(feedback).toHaveValue("")
    await feedback.fill("New draft while saving")
    await feedback.press("Enter")
    await expect(queue.locator("pre")).toHaveCount(1)
    await expect(queue.locator("pre")).toHaveText("Submit when autosave finishes")
    await expect(feedback).toHaveValue("New draft while saving")
    expect(writes).toEqual([{ path: "/api/files/first.md", method: "PUT", body: { content: "Autosaved before queued feedback", revision: "revision-1" } }])
  } finally { release() }
  await expect(page.getByLabel("Run output")).toHaveText("Queued after autosave")
  await expect(queue).toBeHidden()
  await expect(feedback).toHaveValue("New draft while saving")
  await expect(editor).toHaveValue("Autosaved before queued feedback")
  expect(writes).toEqual([
    { path: "/api/files/first.md", method: "PUT", body: { content: "Autosaved before queued feedback", revision: "revision-1" } },
    { path: "/api/runs/prior-harness/continue", method: "POST", body: { message: "Submit when autosave finishes" } },
  ])
})

test("feedback Enter sends the exact multiline draft and Shift+Enter inserts a newline", async ({ page }) => {
  const { writes, dialogs, errors } = await workspace(page)
  const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
  const message = "  Use the smaller option.\nKeep the existing API.\n"
  await feedback.fill("  Use the smaller option.")
  await feedback.press("End")
  await feedback.press("Shift+Enter")
  await feedback.pressSequentially("Keep the existing API.")
  await feedback.press("Shift+Enter")
  await expect(feedback).toHaveValue(message)
  expect(writes).toEqual([])
  await page.route("**/api/runs/prior-harness/continue", (route) => route.fulfill({ json: { id: "enter-harness" } }))
  await page.route("**/api/runs/enter-harness", (route) => route.fulfill({ json: { ...completed, id: "enter-harness", output: "Enter feedback applied" } }))

  await feedback.press("Enter")

  await expect(page.getByLabel("Run output")).toHaveText("Enter feedback applied")
  await expect(feedback).toHaveValue("")
  await expect(page.getByRole("textbox", { name: "Edit first.md" })).toHaveValue("Saved first.md")
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/continue", method: "POST", body: { message } }])
  expect(dialogs).toEqual([])
  expect(errors).toEqual([])
})

test("feedback Enter ignores modifiers, repeat and composition and guards same-tick submissions", async ({ page }) => {
  const { writes, dialogs, errors } = await workspace(page)
  const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
  const send = page.getByRole("button", { name: "Send & continue" })
  const message = "Submit this only once"
  await feedback.fill(message)
  for (const shortcut of ["Control+Enter", "Meta+Enter", "Alt+Enter"]) {
    await feedback.press(shortcut)
    await expect(send).toBeEnabled()
    expect(writes).toEqual([])
    expect(dialogs).toEqual([])
  }
  for (const ignored of [{ repeat: true }, { isComposing: true }, { keyCode: 229 }]) {
    await feedback.dispatchEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true, ...ignored })
    await expect(send).toBeEnabled()
    expect(writes).toEqual([])
  }
  await feedback.fill(message)
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route("**/api/runs/prior-harness/continue", async (route) => {
    await held
    await route.fulfill({ json: { id: "guarded-enter-harness" } })
  })
  await page.route("**/api/runs/guarded-enter-harness", (route) => route.fulfill({ json: { ...completed, id: "guarded-enter-harness", output: "Single Enter submission applied" } }))
  // Dispatch before React can render disabled controls to exercise the synchronous guard.
  await feedback.evaluate((element) => {
    for (let index = 0; index < 2; index++) element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }))
  })
  await expect(send).toBeDisabled()
  await expect(feedback).toBeDisabled()
  await expect(page.getByLabel("Run output")).toHaveText(completed.output)
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/continue", method: "POST", body: { message } }])
  release()
  await expect(page.getByLabel("Run output")).toHaveText("Single Enter submission applied")
  await expect(feedback).toHaveValue("")
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/continue", method: "POST", body: { message } }])
  expect(dialogs).toEqual([])
  expect(errors).toEqual([])
})

test("feedback Enter submits a second follow-up using the newly returned run ID", async ({ page }) => {
  const { writes, dialogs, errors } = await workspace(page)
  const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
  await page.route("**/api/runs/prior-harness/continue", (route) => route.fulfill({ json: { id: "first-follow-up" } }))
  await page.route("**/api/runs/first-follow-up", (route) => route.fulfill({ json: { ...completed, id: "first-follow-up", output: "First follow-up completed" } }))
  await page.route("**/api/runs/first-follow-up/continue", (route) => route.fulfill({ json: { id: "second-follow-up" } }))
  await page.route("**/api/runs/second-follow-up", (route) => route.fulfill({ json: { ...completed, id: "second-follow-up", output: "Second follow-up completed" } }))

  await feedback.fill("Use option two")
  await feedback.press("Enter")
  await expect(page.getByLabel("Run output")).toHaveText("First follow-up completed")
  await expect(feedback).toHaveValue("")
  await feedback.press("ArrowUp")
  await expect(feedback).toHaveValue("Use option two")
  await feedback.fill("Now add the regression test")
  await expect(page.getByRole("button", { name: "Send & continue" })).toBeEnabled()
  await feedback.press("Enter")
  await expect(page.getByLabel("Run output")).toHaveText("Second follow-up completed")
  await expect(feedback).toHaveValue("")
  await feedback.press("ArrowUp")
  await expect(feedback).toHaveValue("Now add the regression test")
  expect(writes).toEqual([
    { path: "/api/runs/prior-harness/continue", method: "POST", body: { message: "Use option two" } },
    { path: "/api/runs/first-follow-up/continue", method: "POST", body: { message: "Now add the regression test" } },
  ])
  expect(dialogs).toEqual([])
  expect(errors).toEqual([])
})

test("feedback Up Arrow preserves drafts and ignores modifiers, repeat and composition", async ({ page }) => {
  const { writes, errors } = await workspace(page)
  const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
  await feedback.press("ArrowUp")
  await expect(feedback).toHaveValue("")
  const message = "  Previous follow-up.\nKeep whitespace.\n"
  await page.route("**/api/runs/prior-harness/continue", (route) => route.fulfill({ json: { id: "recall-child" } }))
  await page.route("**/api/runs/recall-child", (route) => route.fulfill({ json: { ...running, id: "recall-child", output: "Working on follow-up" } }))
  await feedback.fill(message)
  await feedback.press("Enter")
  await expect(page.getByLabel("Run output")).toHaveText("Working on follow-up")
  await expect(feedback).toHaveValue("")
  for (const shortcut of ["Shift+ArrowUp", "Control+ArrowUp", "Meta+ArrowUp", "Alt+ArrowUp"]) {
    await feedback.press(shortcut)
    await expect(feedback).toHaveValue("")
  }
  for (const ignored of [{ repeat: true }, { isComposing: true }, { keyCode: 229 }]) {
    await feedback.dispatchEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true, ...ignored })
    await expect(feedback).toHaveValue("")
  }
  for (const draft of ["New draft\nSecond line", " "]) {
    await feedback.fill(draft)
    await feedback.press("Control+Home")
    await feedback.press("ArrowUp")
    await expect(feedback).toHaveValue(draft)
  }
  await feedback.fill("")
  await feedback.press("ArrowUp")
  await expect(feedback).toHaveValue(message)
  await expect(page.getByRole("region", { name: "Queued follow-ups" })).toBeHidden()
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/continue", method: "POST", body: { message } }])
  expect(errors).toEqual([])
})

test("feedback Enter retains the exact failed draft and retries the original run", async ({ page }) => {
  const { writes, dialogs, errors } = await workspace(page)
  const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
  const message = "  Please retry option two.\nKeep the API unchanged.\n"
  let attempts = 0
  await page.route("**/api/runs/prior-harness/continue", (route) => ++attempts === 1
    ? route.fulfill({ status: 503, json: { error: "Session temporarily unavailable" } })
    : route.fulfill({ json: { id: "retried-enter-harness" } }))
  await page.route("**/api/runs/retried-enter-harness", (route) => route.fulfill({ json: { ...completed, id: "retried-enter-harness", output: "Retry completed" } }))
  await page.getByLabel("Follow output").uncheck()
  await feedback.fill(message)
  await feedback.press("Enter")
  await expect(page.getByRole("alert")).toContainText("Session temporarily unavailable")
  await expect(feedback).toHaveValue(message)
  await expect(page.getByLabel("Run output")).toHaveText(completed.output)
  await expect(page.getByLabel("Follow output")).not.toBeChecked()
  await expect(page.getByRole("button", { name: "Send & continue" })).toBeEnabled()
  expect(writes).toEqual([{ path: "/api/runs/prior-harness/continue", method: "POST", body: { message } }])

  await feedback.press("Enter")

  await expect(page.getByLabel("Run output")).toHaveText("Retry completed")
  await expect(feedback).toHaveValue("")
  await expect(page.getByRole("alert")).toBeHidden()
  expect(writes).toEqual([
    { path: "/api/runs/prior-harness/continue", method: "POST", body: { message } },
    { path: "/api/runs/prior-harness/continue", method: "POST", body: { message } },
  ])
  expect(dialogs).toEqual([])
  expect(errors).toEqual([])
})

test("feedback validation and failed requests retain the draft and original logs", async ({ page }) => {
  const { writes } = await workspace(page)
  const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
  const send = page.getByRole("button", { name: "Send & continue" })
  await feedback.fill(" \n ")
  await expect(send).toBeDisabled()
  await feedback.fill("a".repeat(16 * 1024 + 1))
  await expect(send).toBeDisabled()
  await feedback.fill("Please use option two")
  await page.route("**/api/runs/prior-harness/continue", (route) => route.fulfill({ status: 409, json: { error: "Missing session metadata" } }))
  await send.click()
  await expect(page.getByRole("alert")).toContainText("Missing session metadata")
  await expect(feedback).toHaveValue("Please use option two")
  await expect(page.getByLabel("Run output")).toHaveText(completed.output)
  await expect(send).toBeEnabled()
  expect(writes).toHaveLength(1)
})

test("Save & run hotkey shares confirmation and guards with the button", async ({ page }) => {
  await page.clock.install()
  await page.clock.pauseAt(new Date(Date.now() + 1000))
  const { writes, dialogs } = await workspace(page)
  const editor = page.getByRole("textbox", { name: "Edit first.md" })
  await editor.fill("Snapshot from shortcut")
  await editor.press("Control+Enter")
  expect(dialogs).toHaveLength(1)
  expect(writes).toEqual([])
  await editor.evaluate((element) => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, repeat: true, bubbles: true }))
    element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: true, bubbles: true }))
  })
  await page.getByRole("textbox", { name: "Filter files" }).press("Control+Enter")
  expect(dialogs).toHaveLength(1)
  page.removeAllListeners("dialog")
  page.on("dialog", (dialog) => dialog.accept())
  await page.route("**/api/files/first.md", (route) => route.fulfill({ json: { name: "first.md", content: "Snapshot from shortcut", revision: "saved-shortcut" } }))
  await page.route("**/api/runs", (route) => route.fulfill({ json: { id: "shortcut-harness" } }))
  await page.route("**/api/runs/shortcut-harness", (route) => route.fulfill({ json: { ...completed, id: "shortcut-harness", status: "running", recoverable: true, output: "Running shortcut" } }))
  await editor.press("Meta+Enter")
  await expect(page.getByLabel("Run output")).toHaveText("Running shortcut")
  await expect(page.getByRole("button", { name: "Save & run" })).toBeEnabled()
  const queued = { ...savedBuild, parent_id: "shortcut-harness", revision: "saved-shortcut" }
  await page.route("**/api/queued-builds", (route) => route.fulfill({ json: [queued] }))
  await page.route("**/api/runs/shortcut-harness/queued-build", (route) => route.fulfill({ json: queued }))
  await editor.press("Control+Enter")
  await expect(page.getByRole("region", { name: "Saved build queue" })).toContainText("waiting")
  await expect(page.getByRole("button", { name: "Save & run" })).toBeDisabled()
  await editor.press("Meta+Enter")
  expect(writes).toEqual([
    { path: "/api/files/first.md", method: "PUT", body: { content: "Snapshot from shortcut", revision: "revision-1" } },
    { path: "/api/runs", method: "POST", body: { name: "first.md", revision: "saved-shortcut", handoff_mode: "manual" } },
    { path: "/api/files/first.md", method: "PUT", body: { content: "Snapshot from shortcut", revision: "saved-shortcut" } },
    { path: "/api/runs/shortcut-harness/queued-build", method: "POST", body: { name: "first.md", revision: "saved-shortcut", handoff_mode: "manual" } },
  ])
})

test.describe("saved editor queue", () => {
  test.beforeEach(async ({ page }) => {
    await page.clock.install()
    await page.clock.pauseAt(new Date(Date.now() + 1000))
  })

  test("active-run execution stays blocked until the saved queue list loads successfully", async ({ page }) => {
    const { writes, dialogs } = await workspace(page, running)
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let available = false
    await page.route("**/api/queued-builds", async (route) => {
      await held
      return available ? route.fulfill({ json: [] }) : route.fulfill({ status: 503, json: { error: "Queue list unavailable" } })
    })
    try {
      await page.reload()
      await expect(page.getByLabel("Run output")).toHaveText(running.output)
      await expect(page.getByRole("button", { name: "Save & run" })).toBeDisabled()
      await page.getByRole("textbox", { name: "Edit first.md" }).press("Control+Enter")
      expect(dialogs).toEqual([])
      expect(writes).toEqual([])
    } finally { release() }
    const queue = page.getByRole("region", { name: "Saved build queue" })
    await expect(queue).toContainText("Queue list unavailable")
    await expect(page.getByRole("button", { name: "Save & run" })).toBeDisabled()
    await page.getByRole("textbox", { name: "Edit first.md" }).press("Meta+Enter")
    expect(dialogs).toEqual([])
    expect(writes).toEqual([])
    available = true
    await page.clock.runFor(2000)
    await expect(queue).toBeHidden()
    await expect(page.getByRole("button", { name: "Save & run" })).toBeEnabled()
  })

  test("declining button and hotkey confirmation writes nothing", async ({ page }) => {
    const { writes, dialogs } = await workspace(page, running)
    const editor = page.getByRole("textbox", { name: "Edit first.md" })
    await editor.fill("Unapproved snapshot")
    await page.getByRole("button", { name: "Save & run" }).click()
    await editor.press("Control+Enter")
    expect(dialogs).toHaveLength(2)
    for (const message of dialogs) {
      expect(message).toMatch(/queue this editor snapshot.*current build finishes successfully/)
      expect(message).toContain("survives page closure and server restart")
      expect(message).toContain("Later saves do not replace this snapshot")
      expect(message).toContain("provider costs")
      expect(message).toContain("Tools are automatically approved once per correlated request, with no persistent grants.")
      expect(message).toContain("SPEC_BUILD_AUTO=1 is not authorization.")
      expect(message).toContain("Runtime questions require user input.")
      expect(message).not.toContain("recommended answers")
    }
    await expect(editor).toHaveValue("Unapproved snapshot")
    await expect(page.getByLabel("Run output")).toHaveText(running.output)
    await expect(page.getByRole("region", { name: "Saved build queue" })).toBeHidden()
    expect(writes).toEqual([])
  })

  test("held save queues only its acknowledged revision and original parent, retaining newer edits and logs", async ({ page }) => {
    const { writes, errors } = await workspace(page, running)
    page.removeAllListeners("dialog")
    const dialogs: string[] = []
    page.on("dialog", async (dialog) => { dialogs.push(dialog.message()); await dialog.accept() })
    const editor = page.getByRole("textbox", { name: "Edit first.md" })
    const build = page.getByRole("button", { name: "Save & run" })
    const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
    await editor.fill("Snapshot approved for execution")
    await feedback.fill("Do not send competing chat")
    await page.getByLabel("Follow output").uncheck()
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    await page.route("**/api/files/first.md", async (route) => {
      await held
      await route.fulfill({ json: { name: "first.md", content: "Snapshot approved for execution", revision: savedBuild.revision } })
    })
    let queued = false
    await page.route("**/api/queued-builds", (route) => route.fulfill({ json: queued ? [savedBuild] : [] }))
    await page.route("**/api/runs/prior-harness/queued-build", (route) => {
      queued = true
      return route.fulfill({ json: savedBuild })
    })
    try {
      await build.evaluate((element: HTMLButtonElement) => { element.click(); element.click() })
      await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled()
      await expect(build).toBeDisabled()
      await expect(page.getByRole("button", { name: "Queue follow-up", exact: true })).toBeDisabled()
      await expect(page.getByLabel("Run output")).toHaveText(running.output)
      await editor.press("Control+Enter")
      await editor.fill("Newer edits must not enter the snapshot")
      // Change the displayed association while PUT is pending: enqueue still belongs to the captured parent.
      await page.route("**/api/files/first.md/run/log", (route) => route.fulfill({ json: { ...running, id: "replacement-parent", output: "Replacement association" } }))
      await page.getByRole("button", { name: "Load nohup output" }).click()
      await expect(page.getByLabel("Run output")).toHaveText("Replacement association")
      expect(writes).toEqual([{ path: "/api/files/first.md", method: "PUT", body: { content: "Snapshot approved for execution", revision: "revision-1" } }])
    } finally { release() }
    await expect(page.getByRole("status")).toContainText("Saved and queued first.md")
    await expect(page.getByRole("region", { name: "Saved build queue" })).toContainText(savedBuild.revision.slice(0, 12))
    await expect(editor).toHaveValue("Newer edits must not enter the snapshot")
    await expect(page.getByRole("region", { name: "Spec editing pane" }).getByText("Unsaved", { exact: true })).toBeVisible()
    await expect(page.getByLabel("Run output")).toHaveText("Replacement association")
    await expect(page.getByLabel("Follow output")).not.toBeChecked()
    await expect(build).toBeDisabled()
    await expect(page.getByRole("button", { name: "Queue follow-up", exact: true })).toBeDisabled()
    await feedback.press("Enter")
    await editor.press("Meta+Enter")
    expect(dialogs).toHaveLength(1)
    expect(writes).toEqual([
      { path: "/api/files/first.md", method: "PUT", body: { content: "Snapshot approved for execution", revision: "revision-1" } },
      { path: "/api/runs/prior-harness/queued-build", method: "POST", body: { name: "first.md", revision: savedBuild.revision, handoff_mode: "manual" } },
    ])
    expect(errors).toEqual([])
  })

  test("queued chat blocks editor execution until canceled", async ({ page }) => {
    const { writes, dialogs } = await workspace(page, running)
    const feedback = page.getByRole("textbox", { name: "Feedback to build session" })
    await feedback.fill("Only continue this session")
    await feedback.press("Enter")
    await expect(page.getByRole("button", { name: "Save & run" })).toBeDisabled()
    await page.getByRole("textbox", { name: "Edit first.md" }).press("Control+Enter")
    await expect(page.getByRole("region", { name: "Saved build queue" })).toBeHidden()
    await page.getByRole("button", { name: "Cancel queued follow-up for first.md", exact: true }).click()
    await expect(page.getByRole("button", { name: "Save & run" })).toBeEnabled()
    expect(writes).toEqual([])
    expect(dialogs).toEqual([])
  })

  test("server dispatch in a background tab recovers the latest association without changing either editor", async ({ page }) => {
    const { writes, errors } = await workspace(page, running)
    const queue = page.getByRole("region", { name: "Saved build queue" })
    let started = false
    let polls = 0
    await page.route("**/api/queued-builds", (route) => {
      polls++
      return route.fulfill({ json: [{ ...savedBuild, ...(started ? { status: "started", id: "queued-child" } : {}) }] })
    })
    await page.clock.runFor(2000)
    await expect(queue).toContainText("waiting")
    await expect(page.getByLabel("Run output")).toHaveText(running.output)
    await page.getByRole("textbox", { name: "Edit first.md" }).fill("Independent first buffer")
    await page.getByRole("tabpanel").getByRole("button", { name: /second\.md/ }).click()
    await page.getByRole("textbox", { name: "Edit second.md" }).fill("Independent second buffer")
    // Keep autosave out of this association-only test while advancing server polls.
    await page.evaluate(() => window.dispatchEvent(new Event("blur")))
    const latest = { ...completed, id: "newer-than-queued-child", output: "Latest first-file build" }
    await page.route("**/api/files/first.md/run", (route) => route.fulfill({ json: latest }))
    started = true
    const recovered = page.waitForResponse("**/api/files/first.md/run")
    await page.clock.runFor(2000)
    await recovered
    await expect(queue).toContainText("started")
    await expect(page.getByLabel("Run output")).toHaveText(second.output)
    await expect(page.getByRole("textbox", { name: "Edit second.md" })).toHaveValue("Independent second buffer")
    await page.getByRole("navigation", { name: "Editor tabs" }).getByRole("button", { name: /^first\.md/ }).click()
    await expect(page.getByLabel("Run output")).toHaveText(latest.output)
    await expect(page.getByRole("textbox", { name: "Edit first.md" })).toHaveValue("Independent first buffer")
    await expect(queue.getByRole("button", { name: "Dismiss queued build for first.md" })).toBeVisible()
    expect(polls).toBe(2)
    expect(writes).toEqual([])
    expect(errors).toEqual([])
  })

  test("saved queue is restored from the server after reload and cancel only deletes the queue entry", async ({ page }) => {
    const { writes, dialogs } = await workspace(page, running)
    page.removeAllListeners("dialog")
    page.on("dialog", (dialog) => dialog.accept())
    let items: typeof savedBuild[] = []
    let polls = 0
    await page.route("**/api/queued-builds", (route) => { polls++; return route.fulfill({ json: items }) })
    await page.route("**/api/files/first.md", (route) => route.fulfill({ json: { name: "first.md", content: "Saved first.md", revision: savedBuild.revision } }))
    await page.route("**/api/runs/prior-harness/queued-build", (route) => {
      items = route.request().method() === "DELETE" ? [] : [savedBuild]
      return route.fulfill({ json: items[0] ?? { ok: true } })
    })
    await page.getByRole("button", { name: "Save & run" }).click()
    const queue = page.getByRole("region", { name: "Saved build queue" })
    await expect(queue).toContainText("waiting")
    await expect(page.getByLabel("Run output")).toHaveText(running.output)
    const beforeReload = polls
    await page.reload()
    await expect(queue).toContainText(savedBuild.revision.slice(0, 12))
    expect(polls).toBeGreaterThan(beforeReload)
    await expect(page.getByRole("textbox", { name: "Edit first.md" })).toHaveValue("Saved first.md")
    await expect(page.getByRole("button", { name: "Save & run" })).toBeDisabled()
    await queue.getByRole("button", { name: "Cancel queued build for first.md" }).click()
    await expect(queue).toBeHidden()
    await expect(page.getByRole("button", { name: "Save & run" })).toBeEnabled()
    await page.clock.runFor(6000)
    await expect(queue).toBeHidden()
    await expect(page.getByLabel("Run output")).toHaveText(running.output)
    expect(writes).toEqual([
      { path: "/api/files/first.md", method: "PUT", body: { content: "Saved first.md", revision: "revision-1" } },
      { path: "/api/runs/prior-harness/queued-build", method: "POST", body: { name: "first.md", revision: savedBuild.revision, handoff_mode: "manual" } },
      { path: "/api/runs/prior-harness/queued-build", method: "DELETE", body: {} },
    ])
    expect(dialogs).toEqual([])
  })

  for (const failure of ["save", "enqueue"]) {
    test(`${failure} errors retain logs and never automatically retry enqueue`, async ({ page }) => {
      const { writes } = await workspace(page, running)
      page.removeAllListeners("dialog")
      page.on("dialog", (dialog) => dialog.accept())
      const editor = page.getByRole("textbox", { name: "Edit first.md" })
      await editor.fill("Snapshot with failed request")
      await page.route("**/api/files/first.md", (route) => failure === "save"
        ? route.fulfill({ status: 409, json: { error: "Save revision conflict" } })
        : route.fulfill({ json: { name: "first.md", content: "Snapshot with failed request", revision: savedBuild.revision } }))
      await page.route("**/api/runs/prior-harness/queued-build", (route) => route.fulfill({ status: 503, json: { error: "Enqueue result unavailable" } }))
      await page.getByRole("button", { name: "Save & run" }).click()
      await expect(page.getByRole("alert")).toContainText(failure === "save" ? "Save revision conflict" : "Enqueue result unavailable")
      await page.clock.runFor(10_000)
      await expect(page.getByLabel("Run output")).toHaveText(running.output)
      await expect(editor).toHaveValue("Snapshot with failed request")
      await expect(page.getByRole("region", { name: "Saved build queue" })).toBeHidden()
      expect(writes).toEqual([
        { path: "/api/files/first.md", method: "PUT", body: { content: "Snapshot with failed request", revision: "revision-1" } },
        ...(failure === "enqueue" ? [{ path: "/api/runs/prior-harness/queued-build", method: "POST", body: { name: "first.md", revision: savedBuild.revision, handoff_mode: "manual" } }] : []),
      ])
    })
  }

  for (const state of ["paused", "remote unavailable"]) {
    test(`${state} queue never client-dispatches a build, even after parent completion`, async ({ page }) => {
      const { writes } = await workspace(page, running)
      const item = { ...savedBuild, ...(state === "paused" ? { status: "paused", reason: "Parent stopped; explicit action required" } : {}) }
      let unavailable = false
      await page.route("**/api/queued-builds", (route) => unavailable
        ? route.fulfill({ status: 503, json: { error: "Remote unavailable" } })
        : route.fulfill({ json: [item] }))
      await page.clock.runFor(2000)
      const queue = page.getByRole("region", { name: "Saved build queue" })
      await expect(queue).toContainText(item.status)
      await page.route("**/api/runs/prior-harness", (route) => route.fulfill({ json: completed }))
      unavailable = state === "remote unavailable"
      await page.clock.runFor(10_000)
      await expect(page.getByLabel("Run output")).toHaveText(completed.output)
      await expect(page.getByRole("button", { name: "Save & run" })).toBeDisabled()
      if (unavailable) await expect(queue).toContainText("Could not check saved build queue: Remote unavailable")
      else await expect(queue).toContainText(item.reason!)
      await page.getByRole("textbox", { name: "Edit first.md" }).press("Control+Enter")
      expect(writes).toEqual([])
      if (!unavailable) {
        await page.route("**/api/runs/prior-harness/queued-build", (route) => route.fulfill({ json: { ok: true } }))
        await page.route("**/api/queued-builds", (route) => route.fulfill({ json: [] }))
        await queue.getByRole("button", { name: "Dismiss queued build for first.md" }).click()
        await expect(queue).toBeHidden()
        expect(writes).toEqual([{ path: "/api/runs/prior-harness/queued-build", method: "DELETE", body: {} }])
      }
    })
  }

  test("Stop reports queue revocation errors even when cancellation was requested", async ({ page }) => {
    const { writes } = await workspace(page, running)
    await page.route("**/api/runs/prior-harness/cancel", (route) => route.fulfill({ json: { ok: true, queue_error: "Queue storage unavailable" } }))
    await page.getByRole("button", { name: "Stop run", exact: true }).click()
    await expect(page.getByRole("alert")).toContainText("Stop requested, but queued build revocation could not be confirmed: Queue storage unavailable")
    expect(writes).toEqual([{ path: "/api/runs/prior-harness/cancel", method: "POST", body: {} }])
  })

  test("plain Save and focused autosave never enqueue or replace a saved snapshot", async ({ page }) => {
    const { writes, dialogs } = await workspace(page, running)
    const editor = page.getByRole("textbox", { name: "Edit first.md" })
    let revision = 1
    await page.route("**/api/files/first.md", (route) => route.fulfill({ json: { name: "first.md", content: route.request().postDataJSON().content, revision: `revision-${++revision}` } }))
    await editor.fill("Plain saved content")
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(page.getByRole("status")).toHaveText("Saved first.md")
    await page.route("**/api/queued-builds", (route) => route.fulfill({ json: [savedBuild] }))
    await page.clock.runFor(2000)
    const queue = page.getByRole("region", { name: "Saved build queue" })
    await expect(queue).toContainText(savedBuild.revision.slice(0, 12))
    await editor.fill("Autosaved later content")
    await page.clock.runFor(500)
    await expect(page.getByRole("region", { name: "Spec editing pane" }).getByText("Saved", { exact: true })).toBeVisible()
    await page.clock.runFor(6000)
    await expect(editor).toHaveValue("Autosaved later content")
    await expect(queue).toContainText(savedBuild.revision.slice(0, 12))
    await expect(page.getByLabel("Run output")).toHaveText(running.output)
    expect(writes).toEqual([
      { path: "/api/files/first.md", method: "PUT", body: { content: "Plain saved content", revision: "revision-1" } },
      { path: "/api/files/first.md", method: "PUT", body: { content: "Autosaved later content", revision: "revision-2" } },
    ])
    expect(dialogs).toEqual([])
  })
})

test("syntax lines and log colors are display-only and safely render HTML as text", async ({ page }) => {
  await workspace(page)
  const source = "## Heading\n# Completed\n- Pending `code`\n```js\n# not completed\n```\n"
  await page.getByRole("textbox", { name: "Edit first.md" }).fill(source)
  const mirror = page.locator(".syntax-mirror")
  await expect(mirror).toHaveText(source)
  await expect(mirror.locator(".syntax-line")).toHaveCount(7)
  await expect(mirror.locator(".syntax-completed")).toHaveText("# Completed\n")
  await expect(mirror.locator(".syntax-line").last()).toHaveAttribute("data-line", "7")
  const logText = "\u001b[31mERROR <img src=x onerror=alert(1)>\u001b[0m\nWARNING retry\nSUCCESS done"
  await page.route("**/api/files/first.md/run/log", (route) => route.fulfill({ json: { ...completed, output: logText } }))
  await page.getByRole("button", { name: "Load nohup output" }).click()
  const output = page.getByLabel("Run output")
  await expect(output).toHaveText("ERROR <img src=x onerror=alert(1)>\nWARNING retry\nSUCCESS done")
  await expect(output.locator("img")).toHaveCount(0)
  await expect(output.locator(".log-error")).toContainText("ERROR")
  await expect(output.locator(".log-warning")).toContainText("WARNING")
  await expect(output.locator(".log-success")).toContainText("SUCCESS")
})

test("large files fall back to editable plain text without a huge syntax tree", async ({ page }) => {
  await workspace(page)
  const source = "a\n".repeat(6000)
  const editor = page.getByRole("textbox", { name: "Edit first.md" })
  // Avoid Chromium's slow native multiline insertion while exercising React's input path.
  await editor.evaluate((node: HTMLTextAreaElement, text) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(node, text)
    node.dispatchEvent(new Event("input", { bubbles: true }))
  }, source)
  await expect(editor).toHaveValue(source)
  await expect(page.getByText("Large file: plain-text display", { exact: false })).toBeVisible()
  await expect(page.locator(".syntax-line")).toHaveCount(0)
  expect(await editor.evaluate((node) => getComputedStyle(node).color)).not.toBe("rgba(0, 0, 0, 0)")
  await editor.fill("## Back to highlighting")
  await expect(page.locator(".syntax-heading")).toHaveText("## Back to highlighting")
})
