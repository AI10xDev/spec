import "./retirement-guard"
import { useInlinePerformanceFixture } from "./inline-performance-fixture"
import { test, expect, type Page, type Route } from "@playwright/test"
import { createServer, type ViteDevServer } from "vite"
import type { MaintenanceView } from "../src/performance-placeholder"

useInlinePerformanceFixture()

// Promoted from planning/recursive-polling.spec.ts. Synthetic state only:
// providers are disabled and every API request is intercepted; no build runs.
let server: ViteDevServer
let url: string
test.beforeAll(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0 } })
  await server.listen()
  url = server.resolvedUrls!.local[0]
})
test.afterAll(async () => { await server?.close() })

function view(): MaintenanceView {
  return {
    source: "fixture:/source", publication: "per_milestone_review", usage: null,
    session: {
      id: "fixture-session", version: 2, name: "saved.md", revision: "a".repeat(64),
      bug_review: true, performance_review: false, interval_seconds: 900,
      next_at: 0, status: "running", reason: "", cycle: null, last_run: null, report: null,
      batch: {
        id: "fixture-batch", status: "running", head: "b".repeat(40), scope: ["Polling"],
        author_name: "Fixture", author_email: "fixture@example.invalid",
        reserved: 1, completed: 0, deadline: 1767229200, clean_sweeps: 0, ledger_revision: 0,
        binding: { task: { base: "b".repeat(40) } }, feedback: [], coverage: [], hypotheses: [],
      },
    },
  }
}
async function fixture(page: Page) {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") })
  await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"))
  const reads: Route[] = []
  const writes: Route[] = []
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  await page.route("**/api/**", route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.method() !== "GET") { writes.push(route); return }
    if (path === "/api/maintenance/sessions") { reads.push(route); return }
    if (path === "/api/config") return route.fulfill({ json: { execution: false, chat: false, completion: false } })
    if (path === "/api/files" || path === "/api/queued-builds") return route.fulfill({ json: [] })
    throw new Error(`Unexpected GET ${path}`)
  })
  await page.goto(`${url}#token=recursive-polling-fixture`)
  const opener = page.getByRole("button", { name: "Performance", exact: true })
  await opener.click()
  await expect.poll(() => reads.length).toBe(1)
  await reads[0].fulfill({ json: view() })
  const panel = page.getByRole("region", { name: "Performance", exact: true })
  const dialog = panel.getByRole("dialog", { name: "Recursive performance" })
  await expect(dialog).toContainText("Batch: running")
  const warning = panel.getByRole("alert").filter({ hasText: /state may be stale/i })
  return { reads, writes, errors, panel, dialog, warning, opener }
}

for (const failure of ["HTTP failure", "hung read"] as const) {
  test(`recursive batch retains stale state after repeated ${failure} until updated readback`, async ({ page }) => {
    const { reads, writes, errors, dialog, warning } = await fixture(page)
    for (let index = 1; index <= 2; index++) {
      await page.clock.runFor(4999)
      expect(reads).toHaveLength(index)
      await page.clock.runFor(1)
      await expect.poll(() => reads.length).toBe(index + 1)
      if (failure === "hung read") {
        const aborted = page.waitForEvent("requestfailed", request => request === reads[index].request())
        await page.clock.runFor(29999)
        expect(reads).toHaveLength(index + 1)
        await page.clock.runFor(1)
        await aborted
      } else {
        await reads[index].fulfill({ status: 503, json: { error: "Fixture temporarily unavailable" } })
      }
      await expect(warning).toBeVisible()
      await expect(warning).toContainText(/retrying shortly/i)
      await expect(warning).toContainText(failure === "hung read" ? "read timed out" : "Fixture temporarily unavailable")
      await expect(dialog.getByRole("status")).toContainText("Batch: running · 0/1 cycles settled/reserved")
      await expect(dialog.getByRole("status")).toContainText(`Task HEAD: ${"b".repeat(40)}`)
      const cancel = dialog.getByRole("button", { name: "Cancel recursive batch" })
      await expect(cancel).toBeEnabled()
      await expect(cancel).toBeInViewport()
      expect(reads).toHaveLength(index + 1)
    }
    await page.clock.runFor(5000)
    await expect.poll(() => reads.length).toBe(4)
    await expect(warning).toBeVisible() // starting a read does not clear stale state
    const recovered = view()
    recovered.session!.version++
    recovered.session!.batch!.completed = 1
    recovered.session!.batch!.head = "c".repeat(40)
    await reads[3].fulfill({ json: recovered })
    await expect(warning).toHaveCount(0)
    await expect(dialog.getByRole("status")).toContainText("1/1 cycles settled/reserved")
    await expect(dialog.getByRole("status")).toContainText(`Task HEAD: ${"c".repeat(40)}`)
    expect(writes).toEqual([])
    expect(errors).toEqual([])
  })
}

for (const viewport of [{ width: 320, height: 900 }, { width: 667, height: 375 }, { width: 1440, height: 900, zoom: 2 }]) {
  test(`read warning leaves Cancel and Close in the initial viewport at ${viewport.width}x${viewport.height}, zoom ${viewport.zoom ?? 1}`, async ({ page }) => {
    await page.setViewportSize(viewport)
    const { reads, writes, errors, panel, dialog, warning } = await fixture(page)
    if (viewport.zoom) await page.evaluate(zoom => { document.documentElement.style.zoom = String(zoom) }, viewport.zoom)
    await page.clock.runFor(5000)
    await expect.poll(() => reads.length).toBe(2)
    await reads[1].fulfill({ status: 503, json: { error: "Read unavailable" } })
    await expect(warning).toBeVisible()
    for (const control of [dialog.getByRole("button", { name: "Cancel recursive batch" }), panel.getByRole("button", { name: "Close Performance" })]) {
      await expect(control).toBeEnabled()
      const p = await panel.boundingBox(); const c = await control.boundingBox()
      expect(p).not.toBeNull(); expect(c).not.toBeNull()
      expect(c!.y).toBeGreaterThanOrEqual(p!.y)
      expect(c!.y + c!.height).toBeLessThanOrEqual(p!.y + p!.height)
      expect(c!.y + c!.height).toBeLessThanOrEqual(viewport.height)
    }
    expect(await panel.evaluate(el => el.scrollTop)).toBe(0)
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    expect(writes).toEqual([])
    expect(errors).toEqual([])
  })
}

test("closing a stale recursive panel aborts its outstanding read and stops polling", async ({ page }) => {
  const { reads, writes, errors, panel, warning, opener } = await fixture(page)
  await page.clock.runFor(5000)
  await expect.poll(() => reads.length).toBe(2)
  await reads[1].fulfill({ status: 503, json: { error: "Read unavailable" } })
  await expect(warning).toBeVisible()
  await page.clock.runFor(5000)
  await expect.poll(() => reads.length).toBe(3)
  const aborted = page.waitForEvent("requestfailed", request => request === reads[2].request())
  await panel.getByRole("button", { name: "Close Performance" }).press("Escape")
  await aborted
  await expect(panel).toHaveCount(0)
  await expect(opener).toBeFocused()
  await page.clock.runFor(60000)
  expect(reads).toHaveLength(3)
  await opener.click()
  await expect.poll(() => reads.length).toBe(4)
  const current = view()
  current.session!.batch!.head = "d".repeat(40)
  await reads[3].fulfill({ json: current })
  await expect(panel).toContainText(`Task HEAD: ${"d".repeat(40)}`)
  // A response to the disposed request must not overwrite the newly mounted view.
  await reads[2].fulfill({ json: view() })
  await page.clock.runFor(5000)
  await expect.poll(() => reads.length).toBe(5)
  await expect(panel).toContainText(`Task HEAD: ${"d".repeat(40)}`)
  await expect(warning).toHaveCount(0)
  expect(writes).toEqual([])
  expect(errors).toEqual([])
})

test("mutation responses do not clear read warnings; successful polling does not clear operation uncertainty", async ({ page }) => {
  const { reads, writes, errors, dialog, warning } = await fixture(page)
  await page.clock.runFor(5000)
  await expect.poll(() => reads.length).toBe(2)
  await reads[1].fulfill({ status: 503, json: { error: "Read unavailable" } })
  await expect(warning).toBeVisible()
  await dialog.getByLabel("Recursive feedback", { exact: true }).fill("Synthetic feedback")
  await dialog.getByRole("button", { name: "Send feedback" }).click()
  await expect.poll(() => writes.length).toBe(1)
  expect(new URL(writes[0].request().url()).pathname).toBe("/api/maintenance/recursive/feedback")
  const updated = view()
  updated.session!.version++
  updated.session!.batch!.feedback = [{ id: "fixture-feedback", text: "Synthetic feedback", consumed: false }]
  await writes[0].fulfill({ json: updated })
  await expect(dialog).toContainText("persisted; awaiting boundary")
  await expect(warning).toBeVisible()

  await dialog.getByRole("button", { name: "Cancel recursive batch" }).click()
  await expect.poll(() => writes.length).toBe(2)
  expect(new URL(writes[1].request().url()).pathname).toBe("/api/maintenance/recursive/cancel")
  expect(writes[1].request().postDataJSON()).toEqual({ id: "fixture-batch" })
  await writes[1].fulfill({ status: 503, json: { error: "Cancel unconfirmed" } })
  await expect(dialog.getByRole("alert").filter({ hasText: "Cancel unconfirmed" })).toContainText("Outcome unconfirmed; do not retry")
  await expect(warning).toBeVisible()
  await page.clock.runFor(5000)
  await expect.poll(() => reads.length).toBe(3)
  await reads[2].fulfill({ json: updated })
  await expect(warning).toHaveCount(0)
  await expect(dialog).toContainText("Operation outcome unknown")
  await expect(dialog.getByRole("alert")).toContainText("Cancel unconfirmed")
  await expect(dialog.getByRole("button", { name: "Cancel recursive batch" })).toBeEnabled()
  expect(writes).toHaveLength(2) // only the two explicit user actions; never retried
  expect(errors).toEqual([])
})
