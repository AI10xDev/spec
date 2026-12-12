import "./retirement-guard"
import { useInlinePerformanceFixture } from "./inline-performance-fixture"
import { test, expect } from "@playwright/test"
import { createServer, type ViteDevServer } from "vite"

useInlinePerformanceFixture()

let server: ViteDevServer
let url: string
test.beforeAll(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0 } })
  await server.listen()
  url = server.resolvedUrls!.local[0]
})
test.afterAll(async () => { await server?.close() })

test("terminal handoff cache cannot erase an explicit missing-log warning or newer output", async ({ page }) => {
  const run = { id: "fixture-run", name: "one.md", status: "completed", recoverable: false, continuable: true, output: "Older backend cache", truncated: false, stage: "builder", approvable: false,
    handoff: { mode: "adaptive", status: "assessing", reason: "awaiting_validated_builder", child_id: null, authorization: null } }
  let missing = false
  let polls = 0
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname
    if (path === "/api/config") return route.fulfill({ json: { execution: true, chat: false, completion: false } })
    if (path === "/api/files") return route.fulfill({ json: [{ name: run.name, bytes: 4, modified: 0 }] })
    if (path === "/api/files/one.md") return route.fulfill({ json: { name: run.name, content: "Spec", revision: "r1" } })
    if (path === "/api/files/one.md/run") return route.fulfill({ json: run })
    if (path === "/api/files/one.md/run/log") return route.fulfill({ json: { ...run, status: missing ? "unavailable (remote run directory missing)" : "completed", output: missing ? run.output : "Newer explicit disk output" } })
    if (path === "/api/runs/fixture-run") { polls++; return route.fulfill({ json: run }) }
    if (path === "/api/queued-builds") return route.fulfill({ json: [] })
    if (path === "/api/repository") return route.fulfill({ json: { connected: false } })
    throw new Error(`Unexpected request: ${path}`)
  })
  await page.goto(`${url}#token=retirement-fixture`)
  await page.getByRole("tabpanel").getByRole("button", { name: /one.md/ }).click()
  await expect.poll(() => polls).toBeGreaterThan(0)
  const load = page.getByRole("button", { name: "Load nohup output", exact: true })
  await load.click()
  await expect(page.getByLabel("Run output", { exact: true })).toHaveText("Newer explicit disk output")
  missing = true
  await load.click()
  await expect(page.locator(".output-pane .badge")).toContainText("unavailable")
  const before = polls
  await expect.poll(() => polls, { timeout: 8000 }).toBeGreaterThan(before)
  await expect(page.getByLabel("Run output", { exact: true })).toHaveText("Newer explicit disk output")
  await expect(page.locator(".output-pane .badge")).toContainText("unavailable")
})

for (const width of [320, 390, 1440]) {
  for (const execution of [false, true]) {
    test(`maintenance panel lifecycle at ${width}px, execution=${execution}`, async ({ page, context }) => {
      const unexpected: string[] = []
      const errors: string[] = []
      context.on("page", child => child.on("pageerror", error => errors.push(error.message)))
      page.on("pageerror", error => errors.push(error.message))
      await context.route("**/api/**", route => {
        const request = route.request()
        const path = new URL(request.url()).pathname
        if (request.method() === "GET") {
          if (path === "/api/config") return route.fulfill({ json: { execution, chat: false, completion: false } })
          if (path === "/api/maintenance/sessions") return route.fulfill({ json: { session: null, source: execution ? "fixture:/source" : null, publication: "per_milestone_review", usage: null } })
          if (path === "/api/files") return route.fulfill({ json: ["one.md", "two.md"].map(name => ({ name, bytes: 4, modified: 0 })) })
          if (["/api/files/one.md", "/api/files/two.md"].includes(path)) return route.fulfill({ json: { name: path.split("/").at(-1), content: "Untouched editor", revision: "r1" } })
          if (path.endsWith("/run")) return route.fulfill({ json: null })
          if (path === "/api/queued-builds") return route.fulfill({ json: [] })
          if (path === "/api/repository") return route.fulfill({ json: { connected: false, dirty: false, directory: null, model: "fixture" } })
          // Settings may report unavailable, but must still disable the button.
          if (path.startsWith("/api/settings")) return route.fulfill({ status: 503, json: { error: "Fixture settings unavailable" } })
        }
        unexpected.push(`${request.method()} ${path}`)
        return route.fulfill({ status: 404, json: { error: "Unexpected request" } })
      })
      await page.setViewportSize({ width, height: 900 })
      await page.clock.install()
      await page.goto(`${url}#token=retirement-fixture`)
      const button = page.getByRole("button", { name: "Performance", exact: true })
      const panel = page.getByRole("region", { name: "Performance", exact: true })
      await expect(button).toHaveAttribute("aria-expanded", "false")
      await page.clock.fastForward(10_000)
      for (const key of ["Enter", " ", "Enter"]) {
        await button.focus()
        await button.press(key)
        await expect(panel).toContainText("Continuous, bounded source reviews.")
        const close = panel.getByRole("button", { name: "Close Performance" })
        await expect(close).toBeFocused()
        await close.press("Escape")
        await expect(panel).toHaveCount(0)
        await expect(button).toBeFocused()
      }
      await button.click()
      await panel.getByRole("button", { name: "Close Performance" }).click()
      await expect(button).toBeFocused()
      for (const name of ["one.md", "two.md"]) {
        await page.getByRole("tabpanel").getByRole("button", { name: new RegExp(name) }).click()
        await expect(page.getByRole("textbox", { name: `Edit ${name}` })).toHaveValue("Untouched editor")
      }
      await button.click()
      await page.getByRole("button", { name: "Settings", exact: true }).click()
      await expect(button).toBeDisabled()
      await expect(panel).toBeHidden()
      // Reload exercises unmount; panel visibility is local, desired modes are server-owned.
      await page.reload()
      await expect(button).toBeEnabled()
      await expect(button).toHaveAttribute("aria-expanded", "false")
      const popup = page.waitForEvent("popup")
      await page.getByRole("button", { name: "Maximize output", exact: true }).click()
      const output = await popup
      await expect(output.getByRole("button", { name: "Restore output", exact: true })).toBeVisible()
      await expect(output.getByRole("button", { name: "Performance output", exact: true })).toHaveCount(0)
      // Restore intentionally closes this popup during the click. Accept only
      // that closure race, then prove the parent actually restored the controls.
      await output.getByRole("button", { name: "Restore output", exact: true }).click({ noWaitAfter: true }).catch(error => {
        if (!output.isClosed() || !String(error).includes("has been closed")) throw error
      })
      await expect.poll(() => output.isClosed()).toBe(true)
      await expect(page.getByRole("button", { name: "Maximize output", exact: true })).toBeVisible()
      await expect(page.getByRole("button", { name: "Restore output here", exact: true })).toHaveCount(0)
      await page.clock.fastForward(10_000)
      await expect(page.getByRole("button", { name: "Run Gemma RL (built)", exact: true })).toHaveCount(0)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      expect(unexpected).toEqual([])
      expect(errors).toEqual([])
    })
  }
}
