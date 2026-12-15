import "./retirement-guard"
import { blockPerformancePopup } from "./inline-performance-fixture"
import { escapePerformancePopup } from "./performance-popup-close"
import { test, expect } from "@playwright/test"
import { spawn, type ChildProcess } from "node:child_process"
import { mkdtemp, mkdir, writeFile, access, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

// Real Rust + freshly built UI. No inherited credentials, real SSH or tick driver.
let child: ChildProcess
let directory: string
let url: string
let workspace: string
let sshMarker: string

test.beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "spec-performance-review-"))
  workspace = path.join(directory, "workspace")
  await mkdir(workspace, { mode: 0o700 })
  await writeFile(path.join(workspace, "review.md"), "Review this local fixture only.\n")
  sshMarker = path.join(directory, "ssh-called")
  const ssh = path.join(directory, "ssh-fixture")
  await writeFile(ssh, `#!/bin/sh\n/usr/bin/touch '${sshMarker}'\nexit 99\n`, { mode: 0o700 })
  child = spawn(path.resolve("../backend/target/debug/spec"), [], {
    cwd: directory,
    env: {
      PATH: process.env.PATH, HOME: directory,
      SPEC_WORKSPACE: workspace, SPEC_UI_DIR: path.resolve("dist"), SPEC_PORT: "0",
      SPEC_AI_ENV_FILE: "/dev/null", SPEC_SSH_BINARY: ssh,
      SPEC_SSH_TARGET: "fixture.invalid", SPEC_SSH_WORKSPACE: path.join(directory, "never-executed"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  // Drain without publishing potentially sensitive startup output.
  child.stderr!.resume()
  url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Local fixture backend did not start")), 10000)
    let text = ""
    child.stdout!.on("data", chunk => {
      text += chunk.toString()
      const match = text.match(/Spec: (http:\/\/127\.0\.0\.1:\d+\/#token=[a-f0-9]+)/)
      if (match) { clearTimeout(timer); resolve(match[1]) }
    })
    child.once("error", e => { clearTimeout(timer); reject(e) })
    child.once("exit", () => { clearTimeout(timer); reject(new Error("Local fixture backend exited")) })
  })
})

test.afterAll(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000)
      child.once("exit", () => { clearTimeout(timer); resolve() })
      child.kill("SIGTERM")
    })
  }
  if (directory) await rm(directory, { recursive: true, force: true })
})

for (const { width, inline } of [
  ...[320, 390, 1440].map(width => ({ width, inline: false })),
  { width: 320, inline: true },
]) {
  test(`real backend binding, persisted switches and Stop at ${width}px (${inline ? "inline fallback" : "detached"}) without dispatch`, async ({ page, context }, info) => {
    if (inline) await blockPerformancePopup(page)
    const errors: string[] = []
    const forbidden: string[] = []
    page.on("pageerror", e => errors.push(e.message))
    context.on("request", request => {
      const p = new URL(request.url()).pathname
      const method = request.method()
      if ((p.startsWith("/api/maintenance/") && method !== "GET" && !(method === "PUT" && p === "/api/maintenance/sessions")) || p.startsWith("/api/performance") || p === "/api/projects/search") forbidden.push(`${method} ${p}`)
    })
    await page.setViewportSize({ width, height: 900 })
    await page.goto(url)
    await page.getByRole("tabpanel").getByRole("button", { name: /review.md/ }).click()
    const opener = page.getByRole("button", { name: "Performance", exact: true })
    async function open() {
      const pending = inline ? null : page.waitForEvent("popup")
      await opener.click()
      const popup = pending ? await pending : page
      if (pending) {
        popup.on("pageerror", e => errors.push(e.message))
        await popup.setViewportSize({ width, height: 650 })
      }
      const panel = popup.getByRole("region", { name: "Performance", exact: true })
      // The redesigned panel uses --surface-deep; its cards use --surface.
      await expect(panel).toHaveCSS("background-color", "rgb(16, 16, 20)")
      return { popup, panel, bugs: panel.getByRole("switch", { name: "Bug review", exact: true }) }
    }
    let { popup, panel, bugs } = await open()
    await expect(panel.getByRole("button", { name: "Bind selected saved spec", exact: true })).toBeDisabled()
    await panel.getByLabel("Spec to maintain", { exact: true }).selectOption("review.md")
    await panel.getByRole("button", { name: "Bind selected saved spec: review.md" }).click()
    await expect(panel.getByLabel("Bound maintenance spec")).toHaveText("review.md")
    await bugs.click()
    await expect(bugs).toBeChecked()
    async function close() {
      const button = panel.getByRole("button", { name: "Close Performance" })
      if (inline) {
        await button.press("Escape")
      } else {
        await button.focus()
        await escapePerformancePopup(popup, page)
      }
      await expect(opener).toBeFocused()
      await expect(page.getByRole("region", { name: "Performance", exact: true })).toHaveCount(0)
    }
    await close()
    await test.step("reload workspace and wait for saved files", async () => {
      await page.reload()
      await expect(page.getByRole("tabpanel").getByRole("button", { name: /review.md/ })).toBeVisible()
    })
    ;({ popup, panel, bugs } = await open())
    await expect(panel.getByLabel("Bound maintenance spec")).toHaveText("review.md")
    await expect(bugs).toBeChecked()
    await expect(panel).toContainText("waiting")
    await expect(panel.getByLabel("Spec to maintain", { exact: true })).toHaveValue("")
    await expect(panel.getByRole("button", { name: "Bind selected saved spec", exact: true })).toBeDisabled()
    await popup.screenshot({ path: info.outputPath(`performance-open-${width}.png`) })
    const geometry = await panel.evaluate(el => ({ scrollTop: el.scrollTop, height: el.clientHeight, scrollHeight: el.scrollHeight }))
    await info.attach("initial-panel-geometry", { body: JSON.stringify(geometry), contentType: "application/json" })
    expect(geometry.scrollTop).toBe(0)
    const bounds = await panel.boundingBox()
    for (const control of [panel.getByRole("button", { name: "Stop both reviews" }), panel.locator('p[role="status"]').first()]) {
      const box = await control.boundingBox()
      expect(box!.y).toBeGreaterThanOrEqual(bounds!.y)
      expect(box!.y + box!.height).toBeLessThanOrEqual(bounds!.y + bounds!.height)
    }
    await panel.getByRole("button", { name: "Stop both reviews" }).click()
    await expect(bugs).not.toBeChecked()
    await expect(panel.locator('p[role="status"]').first()).toHaveText("off")
    await expect(panel.getByRole("switch", { name: "Performance review", exact: true })).not.toBeChecked()
    expect(await popup.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await close()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expect(errors).toEqual([])
    expect(forbidden).toEqual([])
    // Ordinary editor/repository recovery can probe the fail-closed SSH stub.
    // It only touches a marker and exits 99; it never executes a remote command.
    await info.attach("ssh-stub-probed", { body: JSON.stringify({ probed: await access(sshMarker).then(() => true, () => false) }), contentType: "application/json" })
    // Actual router authentication, not a mocked authorization response.
    const unauth = await page.request.get(new URL("/api/maintenance/sessions", url).href)
    expect(unauth.status()).toBe(401)
    const state = await page.request.get(new URL("/api/maintenance/sessions", url).href, {
      headers: { Authorization: `Bearer ${new URLSearchParams(new URL(url).hash.slice(1)).get("token")}` },
    })
    expect(state.status()).toBe(200)
    expect((await state.json()).session).toMatchObject({ name: "review.md", bug_review: false, performance_review: false, cycle: null, last_run: null, status: "off" })
  })
}

// Slow-read and write-race acceptance lives in maintenance-polling.spec.ts.
// Build frontend/dist and backend/target/debug/spec before running this real-route suite.
