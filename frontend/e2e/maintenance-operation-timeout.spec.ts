import "./retirement-guard"
import { useInlinePerformanceFixture } from "./inline-performance-fixture"
import { test, expect, type Route } from "@playwright/test"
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

for (const operation of ["mode update", "publication reconciliation"]) {
  test(`hung ${operation}: bounded wait, durable uncertainty, fresh Stop and no retry`, async ({ page }) => {
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") })
    await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"))
    const state: MaintenanceView = {
      source: "fixture:/source", usage: null, publication: "per_milestone_review",
      session: { id: "fixture", version: 1, name: "saved.md", revision: "a".repeat(64),
        bug_review: true, performance_review: false, interval_seconds: 900,
        next_at: 0, status: "waiting", reason: "", cycle: null, last_run: null, report: null },
    }
    if (operation === "publication reconciliation") {
      state.session!.cycle = { id: "fixture-cycle", mode: "bugs" }
      state.milestone = { review_hash: "fixture-hash", evidence: "Mock evidence", status: "uncertain",
        run_id: "fixture-publication", result: null,
        plan: { id: "fixture-milestone", generation: 1, action: "issue", title: "Fixture", body: "Fixture",
          target: { repository: "AI10xDev/fixture", branch: "fixture", login: "AI10x" },
          artifact: { base: "fixture-base", diff: "", files: [] } } }
    }
    let reads = 0
    const writes: Route[] = []
    await page.route("**/api/**", route => {
      const { pathname: path } = new URL(route.request().url())
      if (path === "/api/maintenance/sessions" && route.request().method() === "GET") {
        reads++; return route.fulfill({ json: state })
      }
      if (path.startsWith("/api/maintenance/")) { writes.push(route); return }
      if (path === "/api/config") return route.fulfill({ json: { execution: false, chat: false, completion: false } })
      if (path === "/api/files" || path === "/api/queued-builds") return route.fulfill({ json: [] })
      throw new Error(`Unexpected ${path}`)
    })
    await page.goto(`${url}#token=timeout-fixture`)
    const opener = page.getByRole("button", { name: "Performance", exact: true })
    await opener.click()
    const panel = page.getByRole("region", { name: "Performance", exact: true })
    const stop = panel.getByRole("button", { name: "Stop both reviews" })
    await expect(stop).toBeEnabled()
    if (operation === "mode update") await panel.getByRole("switch", { name: "Performance review", exact: true }).click()
    else await panel.getByRole("button", { name: "Reconcile publication — read only" }).click()
    await expect.poll(() => writes.length).toBe(1)
    await page.clock.runFor(31000)
    await expect(panel).toContainText("Operation outcome unknown")
    await expect.poll(async () => { await page.clock.runFor(1000); return reads }).toBeGreaterThan(1)
    await expect(stop).toBeEnabled()
    await expect(panel.getByRole("switch", { name: "Performance review", exact: true })).toBeDisabled()
    expect(writes).toHaveLength(1)
    await panel.getByRole("button", { name: "Close Performance" }).click()
    await opener.click()
    await expect(panel).toContainText("Operation outcome unknown")
    await expect(stop).toBeEnabled()
    await page.reload()
    await opener.click()
    await expect(panel).toContainText("Operation outcome unknown")
    await expect(stop).toBeEnabled()
    // A successful old-state GET cannot clear uncertainty, even after reload.
    await stop.click()
    await expect.poll(() => writes.length).toBe(2)
    expect(writes[1].request().postDataJSON()).toMatchObject({ version: 1, bug_review: false, performance_review: false })
    await writes[1].fulfill({ status: 409, json: { error: "Session changed; refresh" } })
    await expect(panel).toContainText("Operation outcome unknown")
    await expect(stop).toBeDisabled()
    state.session!.version = 2
    const beforeRefresh = reads
    await expect.poll(async () => { await page.clock.runFor(1000); return reads }).toBeGreaterThan(beforeRefresh)
    await expect(stop).toBeEnabled()
    expect(writes).toHaveLength(2) // A conflict never retries Stop automatically.
    await stop.click()
    await expect.poll(() => writes.length).toBe(3)
    expect(writes[2].request().postDataJSON()).toMatchObject({ version: 2, bug_review: false, performance_review: false })
    state.session!.version = 3; state.session!.bug_review = false; state.session!.status = "stopping"
    await writes[2].fulfill({ json: state })
    await expect(panel).not.toContainText("Operation outcome unknown")
    // Late completion of the aborted request cannot restore the older view.
    await writes[0].fulfill({ json: { ...state, source: "STALE" } }).catch(() => {})
    await expect(panel).not.toContainText("STALE")
    expect(writes).toHaveLength(3)
  })
}
