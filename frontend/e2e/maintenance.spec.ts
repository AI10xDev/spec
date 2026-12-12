import "./retirement-guard"
import { useInlinePerformanceFixture } from "./inline-performance-fixture"
import { test, expect } from "@playwright/test"
import { createServer, type ViteDevServer } from "vite"
import type { MaintenanceSession } from "../src/performance-placeholder"

useInlinePerformanceFixture()

let server: ViteDevServer
let url: string
test.beforeAll(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0 } })
  await server.listen(); url = server.resolvedUrls!.local[0]
})
test.afterAll(async () => { await server?.close() })

test("independent desired modes persist across panel closure and reload; failed write is not optimistic", async ({ page }) => {
  let session: MaintenanceSession | null = null
  let reject = false
  const writes: Record<string, unknown>[] = []
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname
    if (path === "/api/maintenance/sessions") {
      if (route.request().method() === "PUT") {
        const body = route.request().postDataJSON()
        writes.push(body)
        if (reject) return route.fulfill({ status: 409, json: { error: "Maintenance changed" } })
        session = { id: "fixture", next_at: 0, cycle: null, last_run: null, report: null,
          ...body, version: body.version + 1, status: body.bug_review || body.performance_review ? "waiting" : "off", reason: "" }
      }
      return route.fulfill({ json: { session, source: "fixture:/source", publication: "per_milestone_review", usage: null } })
    }
    if (path === "/api/config") return route.fulfill({ json: { execution: true, chat: false, completion: false } })
    if (path === "/api/files") return route.fulfill({ json: [{ name: "a.md", bytes: 4, modified: 0 }] })
    if (path === "/api/files/a.md") return route.fulfill({ json: { name: "a.md", revision: "r1", content: "Saved spec" } })
    if (path === "/api/files/a.md/run") return route.fulfill({ json: null })
    if (path === "/api/queued-builds") return route.fulfill({ json: [] })
    if (path === "/api/repository") return route.fulfill({ json: { connected: false } })
    throw new Error(`Unexpected request: ${route.request().method()} ${path}`)
  })
  await page.goto(`${url}#token=maintenance-fixture`)
  await page.getByRole("tabpanel").getByRole("button", { name: /a.md/ }).click()
  const open = page.getByRole("button", { name: "Performance", exact: true })
  await open.click()
  const bugs = page.getByRole("switch", { name: "Bug review", exact: true })
  const perf = page.getByRole("switch", { name: "Performance review", exact: true })
  await expect(bugs).not.toBeChecked(); await expect(perf).not.toBeChecked()
  await page.getByLabel("Spec to maintain", { exact: true }).selectOption("a.md")
  await page.getByRole("button", { name: "Bind selected saved spec: a.md" }).click()
  // Persisted switches intentionally do not optimistically change on click.
  await bugs.click(); await expect(bugs).toBeChecked(); await expect(perf).not.toBeChecked()
  await page.getByRole("button", { name: "Close Performance" }).click()
  await page.reload(); await open.click()
  await expect(bugs).toBeChecked(); await expect(perf).not.toBeChecked()
  reject = true
  await perf.click()
  await expect(page.getByRole("alert")).toContainText("Maintenance changed")
  await expect(perf).not.toBeChecked(); await expect(bugs).toBeChecked()
  reject = false
  await page.getByRole("button", { name: "Stop both reviews" }).click()
  await expect(bugs).not.toBeChecked(); await expect(perf).not.toBeChecked()
  expect(writes[0]).toMatchObject({ version: 0, name: "a.md", revision: "r1", bug_review: false, performance_review: false })
  expect(writes.at(-1)).toMatchObject({ bug_review: false, performance_review: false })
  await expect(page.getByRole("region", { name: "Performance", exact: true })).toContainText("Publication requires a separate exact milestone review")
})
