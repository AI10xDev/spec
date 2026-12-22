import "./retirement-guard"
import { useInlinePerformanceFixture } from "./inline-performance-fixture"
import { test, expect, type Page, type Route } from "@playwright/test"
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

async function fixture(page: Page, options: { holdB?: boolean; failB?: boolean; invalidB?: boolean; holdWrites?: boolean } = {}) {
  let session: MaintenanceSession | null = null
  const writes: Record<string, unknown>[] = []
  const releaseWrites: (() => void)[] = []
  let releaseB!: () => void
  const blocked = new Promise<void>(resolve => { releaseB = resolve })
  const observed = { requestedB: false, returnedB: false, deletedB: false }
  await page.route("**/api/**", async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path === "/api/maintenance/sessions") {
      if (request.method() === "PUT") {
        const body = request.postDataJSON()
        writes.push(body)
        if (options.holdWrites) await new Promise<void>(resolve => { releaseWrites.push(resolve) })
        if (body.version !== (session?.version ?? 0)) return route.fulfill({ status: 409, json: { error: "Stale version" } })
        session = { id: "fixture", next_at: 0, cycle: null, last_run: null, report: null, ...body,
          version: body.version + 1, status: body.bug_review || body.performance_review ? "waiting" : "off", reason: "" }
      }
      return route.fulfill({ json: { session, source: "root@vm-fixture:/source", publication: "per_milestone_review", usage: null } })
    }
    if (path === "/api/config") return route.fulfill({ json: { execution: true, chat: false, completion: false } })
    if (path === "/api/files") return route.fulfill({ json: ["a.md", "b.md", "c.md"].filter(name => name !== "b.md" || !observed.deletedB).map(name => ({ name, bytes: 12, modified: 0 })) })
    for (const name of ["a.md", "b.md", "c.md"]) {
      if (path === `/api/files/${name}` && request.method() === "GET") {
        if (name === "b.md") {
          observed.requestedB = true
          if (options.holdB) await blocked
          if (options.failB) return route.fulfill({ status: 503, json: { error: "Saved selection unavailable" } })
          if (observed.deletedB) return route.fulfill({ status: 404, json: { error: "Saved file deleted" } })
          if (options.invalidB) return route.fulfill({ json: { name, revision: null, content: "No saved revision" } })
        }
        await route.fulfill({ json: { name, revision: `r-${name}`, content: `Saved ${name}\n` } }).catch(error => {
          if (!(options.holdB && name === "b.md")) throw error // deliberate aborted request
        })
        if (name === "b.md") observed.returnedB = true
        return
      }
      if (path === `/api/files/${name}/run`) return route.fulfill({ json: null })
    }
    if (path === "/api/queued-builds") return route.fulfill({ json: [] })
    if (path === "/api/repository") return route.fulfill({ json: { connected: false } })
    throw new Error(`Unexpected request: ${request.method()} ${path}`)
  })
  await page.goto(`${url}#token=selection-fixture`)
  await page.getByRole("tabpanel").getByRole("button", { name: /a.md/ }).click()
  return { writes, releaseB, releaseWrites, observed, session: () => session }
}

test("lost first bind offers explicit recovery after unbound readback without retrying", async ({ page }) => {
  const { writes } = await fixture(page)
  let attempts = 0
  await page.route("**/api/maintenance/sessions", route => {
    if (route.request().method() !== "PUT") return route.fallback()
    attempts++
    return route.abort("failed")
  })
  const opener = page.getByRole("button", { name: "Performance", exact: true })
  await opener.click()
  await page.getByLabel("Spec to maintain", { exact: true }).selectOption("b.md")
  await page.getByRole("button", { name: "Bind selected saved spec: b.md" }).click()
  await expect(page.getByText(/Operation outcome unknown/)).toBeVisible()
  await page.getByRole("button", { name: "Close Performance" }).click()
  await opener.click()
  await expect(page.getByLabel("Bound maintenance spec")).toHaveText("Not bound")
  await expect(page.getByRole("switch", { name: "Performance review" })).toBeDisabled()
  expect(attempts).toBe(1)
  expect(writes).toHaveLength(0)
  await page.reload()
  await opener.click()
  const recover = page.getByRole("button", { name: /Recover pending binding/ })
  await expect(recover).toBeEnabled()
  await recover.click()
  const choice = page.getByLabel("Spec to maintain", { exact: true })
  await expect(choice).toBeEnabled()
  await expect(choice).toHaveValue("")
  await expect(page.getByText(/Operation outcome unknown/)).toHaveCount(0)
  await expect(page.getByRole("switch", { name: "Performance review" })).toBeDisabled()
  expect(attempts).toBe(1)
  expect(writes).toHaveLength(0)
  await page.unroute("**/api/maintenance/sessions")
  await choice.selectOption("c.md")
  await page.getByRole("button", { name: "Bind selected saved spec: c.md" }).click()
  await expect(page.getByLabel("Bound maintenance spec")).toHaveText("c.md")
  expect(writes).toHaveLength(1)
  expect(writes[0]).toMatchObject({ version: 0, name: "c.md", rebind: true, bug_review: false, performance_review: false })
})

test("Performance review enables only the explicitly bound revision and survives reopening", async ({ page }) => {
  const { writes } = await fixture(page)
  const opener = page.getByRole("button", { name: "Performance", exact: true })
  const toggle = page.getByRole("switch", { name: "Performance review", exact: true })
  await opener.click()
  await expect(toggle).toBeDisabled()
  await page.getByLabel("Spec to maintain", { exact: true }).selectOption("b.md")
  await page.getByRole("button", { name: "Bind selected saved spec: b.md" }).click()
  await expect(toggle).toBeEnabled()
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await expect(toggle).toBeChecked()
  await page.getByRole("button", { name: "Close Performance" }).click()
  await opener.click()
  await expect(toggle).toBeChecked()
  expect(writes).toHaveLength(2)
  expect(writes[1]).toMatchObject({ version: 1, name: "b.md", revision: "r-b.md", rebind: false, bug_review: false, performance_review: true })
})

test("rejected Performance enable refreshes the binding without an automatic retry or forced Stop", async ({ page }) => {
  const { writes } = await fixture(page)
  await page.getByRole("button", { name: "Performance", exact: true }).click()
  const choice = page.getByLabel("Spec to maintain", { exact: true })
  await choice.selectOption("b.md")
  await page.getByRole("button", { name: "Bind selected saved spec: b.md" }).click()
  const toggle = page.getByRole("switch", { name: "Performance review", exact: true })
  await expect(toggle).toBeEnabled()
  let attempts = 0
  let reads = 0
  let releaseRead!: () => void
  const heldRead = new Promise<void>(resolve => { releaseRead = resolve })
  await page.route("**/api/maintenance/sessions", async route => {
    if (route.request().method() === "PUT") {
      attempts++
      return route.fulfill({ status: 409, json: { error: "Maintenance changed; refresh before retrying" } })
    }
    if (attempts) { reads++; await heldRead }
    return route.fallback()
  })
  await toggle.click()
  await expect.poll(() => reads, { timeout: 10000 }).toBeGreaterThan(0)
  await expect(choice).toBeDisabled()
  await expect(toggle).toBeDisabled()
  releaseRead()
  await expect(choice).toBeEnabled()
  await expect(toggle).not.toBeChecked()
  await expect(page.getByText(/Operation outcome unknown/)).toHaveCount(0)
  expect(attempts).toBe(1)
  expect(writes).toHaveLength(1)
})

test("a failed poll blocks enabling a stale binding until the changed binding is read", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") })
  await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"))
  const { writes, session } = await fixture(page)
  await page.getByRole("button", { name: "Performance", exact: true }).click()
  await page.getByLabel("Spec to maintain", { exact: true }).selectOption("a.md")
  await page.getByRole("button", { name: "Bind selected saved spec: a.md" }).click()
  const toggle = page.getByRole("switch", { name: "Performance review", exact: true })
  await expect(toggle).toBeEnabled()
  let reads = 0
  await page.route("**/api/maintenance/sessions", route => {
    if (route.request().method() !== "GET") return route.fallback()
    if (++reads === 1) return route.fulfill({ status: 503, json: { error: "Poll unavailable" } })
    return route.fallback()
  })
  Object.assign(session()!, { name: "b.md", revision: "r-b.md", version: 2 })
  await page.clock.runFor(5000)
  await expect(page.getByRole("alert")).toContainText("Displayed state may be stale")
  await expect(page.getByLabel("Bound maintenance spec")).toHaveText("a.md")
  await expect(toggle).toBeDisabled()
  await toggle.evaluate((input: HTMLInputElement) => input.click())
  expect(writes).toHaveLength(1)
  await page.clock.runFor(5000)
  await expect(page.getByLabel("Bound maintenance spec")).toHaveText("b.md")
  await expect(toggle).toBeEnabled()
  expect(writes).toHaveLength(1) // fresh state does not replay an enable
  await toggle.click()
  await expect(toggle).toBeChecked()
  expect(writes[1]).toMatchObject({ version: 2, name: "b.md", revision: "r-b.md", performance_review: true })
})

test("timed-out enable stays uncertain across reload and only a successful version-checked Stop reconciles", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") })
  await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"))
  const { writes, session } = await fixture(page)
  const open = page.getByRole("button", { name: "Performance", exact: true })
  await open.click()
  await page.getByLabel("Spec to maintain", { exact: true }).selectOption("b.md")
  await page.getByRole("button", { name: "Bind selected saved spec: b.md" }).click()
  const toggle = page.getByRole("switch", { name: "Performance review", exact: true })
  const stop = page.getByRole("button", { name: "Stop both reviews" })
  const unknown = page.getByText(/Operation outcome unknown/)
  const held: Route[] = []
  await page.route("**/api/maintenance/sessions", route => {
    if (route.request().method() !== "PUT" || !route.request().postDataJSON().performance_review) return route.fallback()
    held.push(route) // server committed, but the browser never received the response
    Object.assign(session()!, { version: 2, performance_review: true, status: "waiting" })
  })
  await toggle.click()
  await expect.poll(() => held.length).toBe(1)
  await page.getByRole("button", { name: "Close Performance" }).click()
  await open.click()
  await expect(page.getByText("Waiting for the pending maintenance response…", { exact: true })).toBeVisible()
  expect(held).toHaveLength(1)
  await page.clock.runFor(30000)
  await expect(unknown).toBeVisible()
  await expect(toggle).toBeChecked()
  await expect(toggle).toBeDisabled()
  await page.reload()
  await open.click()
  await expect(unknown).toBeVisible()
  await expect(stop).toBeEnabled()
  session()!.version = 3 // another client moved the version after readback
  await stop.click()
  await expect(page.getByRole("alert")).toContainText("Stale version")
  await expect(unknown).toBeVisible()
  await expect(stop).toBeEnabled()
  await stop.click()
  await expect(unknown).toHaveCount(0)
  await expect(toggle).not.toBeChecked()
  expect(held).toHaveLength(1)
  expect(writes.slice(1)).toMatchObject([
    { version: 2, name: "b.md", bug_review: false, performance_review: false },
    { version: 3, name: "b.md", bug_review: false, performance_review: false },
  ])
})

test("a hung selection times out and can be replaced without submitting a bind", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") })
  await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"))
  const { writes, releaseB, observed } = await fixture(page, { holdB: true })
  await page.getByRole("button", { name: "Performance", exact: true }).click()
  const choice = page.getByLabel("Spec to maintain", { exact: true })
  await choice.selectOption("b.md")
  await expect.poll(() => observed.requestedB).toBe(true)
  await page.clock.runFor(30000)
  await expect(page.getByRole("alert")).toContainText("Saved selection timed out")
  await expect(page.getByRole("button", { name: "Bind selected saved spec", exact: true })).toBeDisabled()
  await choice.selectOption("c.md")
  releaseB()
  await expect(page.getByRole("button", { name: "Bind selected saved spec: c.md" })).toBeEnabled()
  expect(writes).toHaveLength(0)
})

test("a definitive bind rejection after panel close does not lock Performance on reopen", async ({ page }) => {
  const { writes } = await fixture(page)
  const opener = page.getByRole("button", { name: "Performance", exact: true })
  const choice = page.getByLabel("Spec to maintain", { exact: true })
  const held = new Promise<import("@playwright/test").Route>(resolve => {
    void page.route("**/api/maintenance/sessions", route => {
      if (route.request().method() === "PUT") resolve(route)
      else return route.fallback()
    })
  })
  await opener.click()
  await choice.selectOption("a.md")
  await page.getByRole("button", { name: "Bind selected saved spec: a.md" }).click()
  const request = await held
  await page.getByRole("button", { name: "Close Performance" }).click()
  await expect(choice).not.toBeAttached()
  const finished = page.waitForEvent("requestfinished", r => r === request.request())
  await request.fulfill({ status: 409, json: { error: "Saved revision changed" } })
  await finished
  await opener.click()
  await expect(page.getByLabel("Bound maintenance spec")).toHaveText("Not bound")
  await expect(choice).toBeEnabled()
  expect(writes).toHaveLength(0)
})

test("pending bind, enable and disable settle across Performance remounts without retry", async ({ page }) => {
  const { writes, releaseWrites } = await fixture(page, { holdWrites: true })
  const opener = page.getByRole("button", { name: "Performance", exact: true })
  const close = page.getByRole("button", { name: "Close Performance" })
  const bound = page.getByLabel("Bound maintenance spec")
  const toggle = page.getByRole("switch", { name: "Performance review", exact: true })
  await opener.click()
  await page.getByLabel("Spec to maintain", { exact: true }).selectOption("b.md")
  await page.getByRole("button", { name: "Bind selected saved spec: b.md" }).click()
  await expect.poll(() => releaseWrites.length).toBe(1)
  await close.click()
  await opener.click()
  await expect(page.getByText("Waiting for the pending maintenance response…", { exact: true })).toBeVisible()
  releaseWrites[0]()
  await expect(bound).toHaveText("b.md")
  await expect(toggle).not.toBeChecked()

  for (const [index, enabled] of [true, false].entries()) {
    await expect(toggle).toBeEnabled()
    await toggle.evaluate((button: HTMLInputElement) => { button.click(); button.click() })
    await expect.poll(() => releaseWrites.length).toBe(index + 2)
    await expect(toggle).toBeDisabled()
    const finished = page.waitForEvent("requestfinished", request => request.method() === "PUT" && request.url().endsWith("/maintenance/sessions"))
    await close.click()
    releaseWrites[index + 1]()
    await finished
    await opener.click()
    await expect(toggle).toBeEnabled()
    await expect(toggle).toBeChecked({ checked: enabled })
    expect(writes[index + 1]).toMatchObject({ name: "b.md", revision: "r-b.md", version: index + 1, performance_review: enabled, rebind: false })
  }
  expect(writes).toHaveLength(3)
})

test("a definitively rejected initial bind does not strand an unbound panel", async ({ page }) => {
  const { writes } = await fixture(page)
  let rejected = false
  await page.route("**/api/maintenance/sessions", route => {
    if (route.request().method() === "PUT" && !rejected) {
      rejected = true
      return route.fulfill({ status: 409, json: { error: "Saved revision changed" } })
    }
    return route.fallback()
  })
  await page.getByRole("button", { name: "Performance", exact: true }).click()
  await page.getByLabel("Spec to maintain", { exact: true }).selectOption("a.md")
  const bind = page.getByRole("button", { name: "Bind selected saved spec: a.md" })
  await bind.click()
  await expect(page.getByRole("alert")).toContainText("Binding rejected")
  await expect(page.getByLabel("Bound maintenance spec")).toHaveText("Not bound")
  await expect(bind).toBeEnabled()
  expect(writes).toHaveLength(0)
  // Refresh/retry is an explicit user action after a definitive rejection.
  await page.getByRole("button", { name: "Refresh saved selection" }).click()
  await bind.click()
  await expect(page.getByLabel("Bound maintenance spec")).toHaveText("a.md")
  expect(writes).toHaveLength(1)
})

test("explicit saved-file binding stays Off and does not retarget with tabs or panel reopening", async ({ page }) => {
  const { writes } = await fixture(page)
  await page.getByRole("button", { name: "Performance", exact: true }).click()
  const choice = page.getByLabel("Spec to maintain", { exact: true })
  const bound = page.getByLabel("Bound maintenance spec")
  await expect(choice).toHaveValue("")
  await expect(page.getByRole("switch", { name: "Bug review", exact: true })).toBeDisabled()
  await choice.selectOption("a.md")
  await page.getByRole("button", { name: "Bind selected saved spec: a.md" }).click()
  await expect(bound).toHaveText("a.md")
  expect(writes[0]).toMatchObject({ name: "a.md", revision: "r-a.md", rebind: true, bug_review: false, performance_review: false })
  await page.getByRole("tabpanel").getByRole("button", { name: /b.md/ }).click()
  await expect(choice).toHaveValue("a.md")
  await expect(page.getByRole("button", { name: "Bind selected saved spec: a.md" })).toBeEnabled()
  await expect(bound).toHaveText("a.md")
  expect(writes).toHaveLength(1)
  await choice.selectOption("c.md")
  await expect(page.getByRole("button", { name: "Bind selected saved spec: c.md" })).toBeEnabled()
  expect(writes).toHaveLength(1)
  await page.getByRole("button", { name: "Bind selected saved spec: c.md" }).click()
  await expect(bound).toHaveText("c.md")
  await expect(page.getByRole("textbox", { name: "Edit b.md", exact: true })).toHaveValue("Saved b.md\n")
  await page.getByRole("button", { name: "Close Performance" }).click()
  await page.getByRole("button", { name: "Performance", exact: true }).click()
  await expect(choice).toHaveValue("")
  await expect(bound).toHaveText("c.md")
  await expect(page.getByRole("button", { name: "Bind selected saved spec", exact: true })).toBeDisabled()
  expect(writes).toHaveLength(2)
  const bugs = page.getByRole("switch", { name: "Bug review", exact: true })
  await bugs.click(); await expect(bugs).toBeChecked()
  await expect(choice).toBeDisabled()
  expect(writes.at(-1)).toMatchObject({ name: "c.md", revision: "r-c.md", rebind: false, bug_review: true })
  await page.reload()
  await page.getByRole("button", { name: "Performance", exact: true }).click()
  await expect(bound).toHaveText("c.md")
  await expect(choice).toHaveValue("")
  await expect(bugs).toBeChecked()
  await page.getByRole("button", { name: "Stop both reviews" }).click()
  await expect(bugs).not.toBeChecked()
  expect(writes.at(-1)).toMatchObject({ name: "c.md", bug_review: false, performance_review: false, rebind: false })
})

test("unsaved selected text cannot be bound even in an inactive tab; another saved file preserves the draft", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") })
  await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"))
  const { writes } = await fixture(page)
  await page.getByRole("textbox", { name: "Edit a.md", exact: true }).fill("Unsaved draft")
  await page.getByRole("button", { name: "Performance", exact: true }).click()
  await page.getByLabel("Spec to maintain", { exact: true }).selectOption("a.md")
  await expect(page.getByRole("button", { name: "Bind selected saved spec: a.md" })).toBeDisabled()
  await expect(page.getByRole("region", { name: "Performance", exact: true })).toContainText("Unsaved text is not uploaded")
  await page.getByRole("tabpanel").getByRole("button", { name: /c.md/ }).click()
  await expect(page.getByRole("button", { name: "Bind selected saved spec: a.md" })).toBeDisabled()
  await page.getByLabel("Spec to maintain", { exact: true }).selectOption("b.md")
  await page.getByRole("button", { name: "Bind selected saved spec: b.md" }).click()
  await expect(page.getByLabel("Bound maintenance spec")).toHaveText("b.md")
  await page.getByRole("navigation", { name: "Editor tabs" }).getByRole("button", { name: /^a.md/ }).click()
  await expect(page.getByRole("textbox", { name: "Edit a.md", exact: true })).toHaveValue("Unsaved draft")
  expect(writes).toHaveLength(1)
  expect(writes[0]).toMatchObject({ name: "b.md", revision: "r-b.md", rebind: true })
})

test("a late saved-file response cannot bind an older selection", async ({ page }) => {
  const { writes, releaseB, observed } = await fixture(page, { holdB: true })
  await page.getByRole("button", { name: "Performance", exact: true }).click()
  const choice = page.getByLabel("Spec to maintain", { exact: true })
  await choice.selectOption("b.md")
  await expect.poll(() => observed.requestedB).toBe(true)
  await choice.selectOption("c.md")
  const bind = page.getByRole("button", { name: "Bind selected saved spec: c.md" })
  await expect(bind).toBeEnabled()
  releaseB()
  await expect.poll(() => observed.returnedB).toBe(true)
  await expect(bind).toBeEnabled()
  await bind.click()
  await expect(page.getByLabel("Bound maintenance spec")).toHaveText("c.md")
  expect(writes).toHaveLength(1)
  expect(writes[0]).toMatchObject({ name: "c.md", revision: "r-c.md" })
})

test("failed saved-file lookup never falls back silently to the focused spec", async ({ page }) => {
  const { writes } = await fixture(page, { failB: true })
  await page.getByRole("button", { name: "Performance", exact: true }).click()
  await page.getByLabel("Spec to maintain", { exact: true }).selectOption("b.md")
  await expect(page.getByRole("alert")).toContainText("Saved selection unavailable")
  await expect(page.getByRole("button", { name: "Bind selected saved spec", exact: true })).toBeDisabled()
  expect(writes).toHaveLength(0)
  await page.getByLabel("Spec to maintain", { exact: true }).selectOption("")
  await expect(page.getByRole("button", { name: "Bind selected saved spec", exact: true })).toBeDisabled()
  expect(writes).toHaveLength(0)
})

test("strict selection requires an explicit saved file before binding", async ({ page }) => {
  const { writes } = await fixture(page)
  await page.getByRole("button", { name: "Performance", exact: true }).click()
  await expect(page.getByLabel("Bound maintenance spec")).toHaveText("Not bound")
  const choice = page.getByLabel("Spec to maintain", { exact: true })
  const bind = page.getByRole("button", { name: /^Bind selected saved spec/ })
  await expect(choice).toHaveValue("")
  await expect(bind).toBeDisabled()
  await expect(choice.getByRole("option", { name: /^Current editor focus/ })).toHaveCount(0)
  await page.getByRole("tabpanel").getByRole("button", { name: /b.md/ }).click()
  await expect(bind).toBeDisabled()
  expect(writes).toHaveLength(0)
  await choice.selectOption("a.md")
  await expect(bind).toBeEnabled()
  await bind.click()
  await expect(page.getByLabel("Bound maintenance spec")).toHaveText("a.md")
  expect(writes).toHaveLength(1)
  expect(writes[0]).toMatchObject({ name: "a.md", revision: "r-a.md", rebind: true, bug_review: false, performance_review: false })
  await expect(page.getByRole("textbox", { name: "Edit b.md", exact: true })).toHaveValue("Saved b.md\n")
})

test("clearing a pending selection discards its late response without fallback", async ({ page }) => {
  const { writes, releaseB, observed } = await fixture(page, { holdB: true })
  await page.getByRole("button", { name: "Performance", exact: true }).click()
  const choice = page.getByLabel("Spec to maintain", { exact: true })
  await choice.selectOption("b.md")
  await expect.poll(() => observed.requestedB).toBe(true)
  const bind = page.getByRole("button", { name: /^Bind selected saved spec/ })
  await expect(bind).toBeDisabled()
  await choice.selectOption("")
  releaseB()
  await expect.poll(() => observed.returnedB).toBe(true)
  await expect(bind).toBeDisabled()
  await expect(page.getByLabel("Bound maintenance spec")).toHaveText("Not bound")
  expect(writes).toHaveLength(0)
})

test("a saved-file response without a revision cannot bind", async ({ page }) => {
  const { writes } = await fixture(page, { invalidB: true })
  await page.getByRole("button", { name: "Performance", exact: true }).click()
  await page.getByLabel("Spec to maintain", { exact: true }).selectOption("b.md")
  await expect(page.getByRole("alert")).toContainText("Saved file identity unavailable")
  await expect(page.getByRole("button", { name: /^Bind selected saved spec/ })).toBeDisabled()
  expect(writes).toHaveLength(0)
})

test("a deleted saved selection cannot bind after lookup or file-list refresh", async ({ page }) => {
  const { writes, observed } = await fixture(page)
  await page.getByRole("button", { name: "Performance", exact: true }).click()
  await page.getByLabel("Spec to maintain", { exact: true }).selectOption("b.md")
  const bind = page.getByRole("button", { name: /^Bind selected saved spec/ })
  await expect(bind).toBeEnabled()
  observed.deletedB = true
  await page.getByRole("button", { name: "Refresh saved selection" }).click()
  await expect(page.getByRole("alert")).toContainText("Saved file deleted")
  await expect(bind).toBeDisabled()
  // A formerly valid response also becomes unusable when the file leaves the list.
  observed.deletedB = false
  await page.getByRole("button", { name: "Refresh saved selection" }).click()
  await expect(bind).toBeEnabled()
  observed.deletedB = true
  await page.getByRole("button", { name: "Refresh file list", exact: true }).click()
  await expect(page.getByLabel("Spec to maintain", { exact: true }).getByRole("option", { name: /^b.md/ })).toHaveCount(0)
  await expect(bind).toBeDisabled()
  expect(writes).toHaveLength(0)
})
