import "./retirement-guard"
import { useInlinePerformanceFixture } from "./inline-performance-fixture"
import { test, expect } from "@playwright/test"
import { createServer, type ViteDevServer } from "vite"
import type { Milestone } from "../src/maintenance-publication"

useInlinePerformanceFixture()
let server: ViteDevServer
let url: string
test.beforeAll(async () => { server = await createServer({ server: { host: "127.0.0.1", port: 0 } }); await server.listen(); url = server.resolvedUrls!.local[0] })
test.afterAll(async () => { await server?.close() })

for (const decision of ["approve", "reject", "request_changes"]) {
  test(`exact publication ${decision} uses separate reviewed hash and confirmation`, async ({ page }) => {
    const requests: Record<string, unknown>[] = []
    let version = 4
    const milestone: Milestone = { review_hash: "reviewed-fingerprint", evidence: "Fixture regression evidence; not a real benchmark", status: "awaiting_review", run_id: null, result: null,
      plan: { id: "milestone", generation: 1, action: "commit_push", title: "Exact reviewed change", body: "Sanitized body", target: { repository: "AI10xDev/fixture", branch: "reviewed-branch", login: "AI10x" }, artifact: { base: "base-sha", files: [{ path: "code.py", mode: "100644" }], diff: "-old\n+new\n<script>untrusted</script>" } } }
    const response = () => ({ source: "fixture:/source", publication: "per_milestone_review", usage: null, milestone, session: { id: "session", version, name: "a.md", revision: "r1", bug_review: true, performance_review: false, interval_seconds: 900, next_at: 0, status: "review_required", reason: "", cycle: { id: "cycle", mode: "bugs" }, last_run: null, report: null } })
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname
      if (path === "/api/maintenance/sessions") return route.fulfill({ json: response() })
      if (path === "/api/maintenance/review") {
        requests.push(route.request().postDataJSON()); version++
        milestone.status = decision === "approve" ? "dispatching" : decision === "reject" ? "rejected" : "changes_requested"
        if (decision === "approve") milestone.run_id = "publication-run"
        return route.fulfill({ json: response() })
      }
      if (path === "/api/config") return route.fulfill({ json: { execution: false, chat: false, completion: false } })
      if (path === "/api/files" || path === "/api/queued-builds") return route.fulfill({ json: [] })
      throw new Error(`Unexpected request ${path}`)
    })
    await page.setViewportSize({ width: 390, height: 900 })
    await page.goto(`${url}#token=fixture`)
    await page.getByRole("button", { name: "Performance", exact: true }).click()
    const panel = page.getByRole("region", { name: "Milestone publication" })
    await expect(panel).toContainText("AI10xDev/fixture")
    await expect(panel).toContainText("reviewed-branch")
    await expect(panel.getByLabel("Exact milestone diff")).toContainText("<script>untrusted</script>")
    await expect(panel.locator("script")).toHaveCount(0)
    const approve = page.getByRole("button", { name: "Approve this exact publication" })
    await expect(approve).toBeDisabled()
    // No editable destination draft can silently change the meaning of an approval.
    await expect(panel.getByLabel("Destination branch", { exact: true })).toHaveCount(0)
    if (decision === "approve") {
      await page.getByRole("checkbox", { name: /I reviewed correctness evidence/ }).check()
      await expect(approve).toBeDisabled()
      await page.getByRole("checkbox", { name: /I reviewed all displayed contents/ }).check()
      await approve.click()
      await expect(page.getByRole("button", { name: "Reconcile publication — read only" })).toBeVisible()
    } else {
      await page.getByRole("button", { name: decision === "reject" ? "Reject publication" : "Request publication changes", exact: true }).click()
      await expect(panel.getByLabel("Destination branch", { exact: true })).toHaveValue("")
    }
    expect(requests).toEqual([{ version: 4, review_hash: "reviewed-fingerprint", decision, validated: decision === "approve", disclosure_reviewed: decision === "approve" }])
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })
}
