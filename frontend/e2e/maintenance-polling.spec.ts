import "./retirement-guard"
import { useInlinePerformanceFixture } from "./inline-performance-fixture"
import { test, expect, type Page, type Route } from "@playwright/test"
import { createServer, type ViteDevServer } from "vite"
import type { MaintenanceView } from "../src/performance-placeholder"

useInlinePerformanceFixture()

let server: ViteDevServer
let url: string
test.beforeAll(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0 } })
  await server.listen(); url = server.resolvedUrls!.local[0]
})
test.afterAll(async () => { await server?.close() })

function view(source = "fixture:/source"): MaintenanceView {
  return { source, usage: null, publication: "per_milestone_review", session: {
    id: "fixture", version: 1, name: "saved.md", revision: "a".repeat(64),
    bug_review: true, performance_review: false, interval_seconds: 900,
    next_at: 0, status: "waiting", reason: "", cycle: null, last_run: null, report: null,
  } }
}
async function fixture(page: Page) {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") })
  await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"))
  const reads: Route[] = []
  const writes: Route[] = []
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname
    if (path.startsWith("/api/maintenance/")) {
      if (path === "/api/maintenance/sessions" && route.request().method() === "GET") reads.push(route)
      else if ((path === "/api/maintenance/sessions" && route.request().method() === "PUT") || path === "/api/maintenance/reconcile") writes.push(route)
      else throw new Error(`Unexpected maintenance dispatch: ${path}`)
      return
    }
    if (path === "/api/config") return route.fulfill({ json: { execution: false, chat: false, completion: false } })
    if (path === "/api/files" || path === "/api/queued-builds") return route.fulfill({ json: [] })
    throw new Error(`Unexpected request: ${path}`)
  })
  await page.goto(`${url}#token=polling-fixture`)
  const opener = page.getByRole("button", { name: "Performance", exact: true })
  await opener.click()
  await expect.poll(() => reads.length).toBe(1)
  const panel = page.getByRole("region", { name: "Performance", exact: true })
  return { reads, writes, panel, opener }
}

test("repeated slow successful reads render; the next poll waits for settlement", async ({ page }) => {
  const { reads, writes, panel } = await fixture(page)
  for (let index = 0; index < 3; index++) {
    await page.clock.runFor(12000)
    expect(reads).toHaveLength(index + 1)
    await reads[index].fulfill({ json: view(`slow-fixture:/source-${index}`) })
    await expect(panel).toContainText(`slow-fixture:/source-${index}`)
    await page.clock.runFor(4999)
    expect(reads).toHaveLength(index + 1)
    await page.clock.runFor(1)
    await expect.poll(() => reads.length).toBe(index + 2)
  }
  expect(writes).toHaveLength(0)
})

test("failed read and a timed-out read recover without overlapping or retrying writes", async ({ page }) => {
  const { reads, writes, panel } = await fixture(page)
  await reads[0].fulfill({ status: 503, json: { error: "Read unavailable" } })
  await expect(panel.getByRole("alert")).toContainText("Read unavailable")
  await page.clock.runFor(5000)
  await expect.poll(() => reads.length).toBe(2)
  await reads[1].fulfill({ json: view() })
  await expect(panel.getByRole("alert")).toHaveCount(0)
  await page.clock.runFor(5000)
  await expect.poll(() => reads.length).toBe(3)
  const aborted = page.waitForEvent("requestfailed", request => request === reads[2].request())
  await page.clock.runFor(30000)
  await aborted
  await expect(panel.getByRole("alert")).toContainText("read timed out")
  expect(reads).toHaveLength(3)
  await expect(panel.getByRole("button", { name: "Stop both reviews" })).toBeEnabled()
  await page.clock.runFor(5000)
  await expect.poll(() => reads.length).toBe(4)
  await reads[3].fulfill({ json: view("recovered:/source") })
  await expect(panel).toContainText("recovered:/source")
  await expect(panel.getByRole("alert")).toHaveCount(0)
  expect(writes).toHaveLength(0)
})

for (const pending of [false, true]) {
  test(`closing cancels ${pending ? "an outstanding read" : "the next poll"}; reopening starts fresh`, async ({ page }) => {
    const { reads, writes, panel, opener } = await fixture(page)
    if (!pending) {
      await reads[0].fulfill({ json: view() })
      await expect(panel).toContainText("fixture:/source")
    }
    const aborted = pending ? page.waitForEvent("requestfailed", request => request === reads[0].request()) : null
    await panel.getByRole("button", { name: "Close Performance" }).press("Escape")
    if (aborted) await aborted
    await expect(opener).toBeFocused()
    await page.clock.runFor(60000)
    expect(reads).toHaveLength(1)
    await opener.click()
    await expect.poll(() => reads.length).toBe(2)
    await reads[1].fulfill({ json: view("reopened:/source") })
    await expect(panel).toContainText("reopened:/source")
    expect(writes).toHaveLength(0)
  })
}

for (const action of ["Stop", "publication reconciliation"]) {
  test(`a stale GET cannot overwrite confirmed ${action}`, async ({ page }) => {
    const { reads, writes, panel } = await fixture(page)
    const initial = view()
    if (action !== "Stop") {
      initial.session!.cycle = { id: "cycle", mode: "bugs" }
      initial.milestone = { review_hash: "fixture-hash", evidence: "Mock evidence", status: "uncertain", run_id: "publication-run", result: null,
        plan: { id: "milestone", generation: 1, action: "issue", title: "Fixture", body: "Fixture", target: { repository: "AI10xDev/fixture", branch: "fixture", login: "AI10x" }, artifact: { base: "base", diff: "", files: [] } } }
    }
    await reads[0].fulfill({ json: initial })
    await expect(panel).toContainText("fixture:/source")
    await page.clock.runFor(5000)
    await expect.poll(() => reads.length).toBe(2)
    await panel.getByRole("button", { name: action === "Stop" ? "Stop both reviews" : "Reconcile publication — read only" }).click()
    await expect.poll(() => writes.length).toBe(1)
    // Read settlement while the mutation is pending must not start more GETs.
    await page.clock.runFor(12000)
    expect(reads).toHaveLength(2)
    const confirmed = structuredClone(initial)
    confirmed.session!.version++
    confirmed.session!.bug_review = false
    confirmed.session!.status = "off"
    if (confirmed.milestone) confirmed.milestone.status = "confirmed"
    await writes[0].fulfill({ json: confirmed })
    await expect(panel.getByRole("switch", { name: "Bug review", exact: true })).not.toBeChecked()
    await reads[1].fulfill({ json: initial })
    // Getting the following poll proves the stale read has settled, rather than
    // merely asserting before its response reaches React. Route fulfillment is
    // not a browser-settlement barrier: advance the paused clock incrementally
    // until the next read instead of racing JSON parsing with one 5s jump.
    await expect.poll(async () => {
      await page.clock.runFor(1000)
      return reads.length
    }, { intervals: [50] }).toBe(3)
    await expect(panel.getByRole("switch", { name: "Bug review", exact: true })).not.toBeChecked()
    if (confirmed.milestone) await expect(panel).toContainText("Publication: confirmed")
    expect(writes).toHaveLength(1)
  })
}

test("polls wait during an uncertain write and recover by reading, never resubmitting", async ({ page }) => {
  const { reads, writes, panel } = await fixture(page)
  await reads[0].fulfill({ json: view() })
  await panel.getByRole("button", { name: "Stop both reviews" }).click()
  await expect.poll(() => writes.length).toBe(1)
  await page.clock.runFor(20000)
  expect(reads).toHaveLength(1)
  await writes[0].fulfill({ status: 503, json: { error: "Write uncertain" } })
  await expect(panel.getByRole("alert")).toContainText("State may have changed")
  await expect(panel.getByRole("switch", { name: "Bug review", exact: true })).toBeChecked()
  await page.clock.runFor(5000)
  await expect.poll(() => reads.length).toBe(2)
  const actual = view(); actual.session!.bug_review = false; actual.session!.status = "off"
  await reads[1].fulfill({ json: actual })
  await expect(panel.getByRole("switch", { name: "Bug review", exact: true })).not.toBeChecked()
  expect(writes).toHaveLength(1)
})

for (const viewport of [{ width: 320, height: 900 }, { width: 390, height: 900 }, { width: 1440, height: 900 }, { width: 667, height: 375 }, { width: 720, height: 450 }, { width: 1440, height: 900, zoom: 2 }]) {
  test(`status, Stop and Close are initially discoverable at ${viewport.width}x${viewport.height}${viewport.zoom ? " with 200% CSS zoom" : ""}`, async ({ page }, info) => {
    await page.setViewportSize(viewport)
    const { reads, panel, writes, opener } = await fixture(page)
    if (viewport.zoom) await page.evaluate(zoom => { document.documentElement.style.zoom = String(zoom) }, viewport.zoom)
    const long = view(`fixture:/source/${"long-source-path/".repeat(12)}`)
    long.session!.name = `${"long-saved-spec-".repeat(10)}.md`
    long.session!.reason = "A long explanation remains available below the controls. ".repeat(10)
    await reads[0].fulfill({ json: long })
    const stop = panel.getByRole("button", { name: "Stop both reviews" })
    await expect(stop).toBeEnabled()
    await expect(panel.getByRole("button", { name: "Close Performance" })).toBeFocused()
    for (const control of [stop, panel.locator('p[role="status"]').first(), panel.getByRole("button", { name: "Close Performance" })]) {
      const p = await panel.boundingBox(); const c = await control.boundingBox()
      expect(p).not.toBeNull(); expect(c).not.toBeNull()
      expect(c!.y).toBeGreaterThanOrEqual(p!.y)
      expect(c!.y + c!.height).toBeLessThanOrEqual(p!.y + p!.height)
      expect(c!.y + c!.height).toBeLessThanOrEqual(viewport.height)
    }
    expect(await panel.evaluate(el => el.scrollTop)).toBe(0)
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: info.outputPath("maintenance-controls.png") })
    await page.keyboard.press("Tab")
    await expect(stop).toBeFocused()
    await page.keyboard.press("Enter")
    await expect.poll(() => writes.length).toBe(1)
    expect(writes[0].request().postDataJSON()).toMatchObject({ name: long.session!.name, revision: long.session!.revision, bug_review: false, performance_review: false })
    const off = structuredClone(long); off.session!.bug_review = false; off.session!.status = "off"
    await writes[0].fulfill({ json: off })
    await expect(stop).toBeDisabled()
    await panel.press("Escape")
    await expect(opener).toBeFocused()
  })
}
