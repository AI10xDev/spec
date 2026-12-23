import "./retirement-guard"
import { test, expect } from "@playwright/test"
import type { Route } from "@playwright/test"
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

let server: ChildProcess
let directory: string
let url: string
let pageErrors: string[]

test.beforeAll(async () => {
  directory = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "spec-e2e-"))
  server = spawn(path.resolve("../backend/target/debug/spec"), [], {
    cwd: path.resolve("../backend"),
    env: { ...process.env, SPEC_WORKSPACE: directory, SPEC_PORT: "0", SPEC_UI_DIR: path.resolve("dist"), SPEC_COMMAND: undefined, SPEC_SSH_TARGET: undefined, SPEC_SSH_WORKSPACE: undefined, SPEC_SSH_KEY: undefined, SPEC_SSH_BINARY: undefined, SPEC_AI_ENV_FILE: "/dev/null", EXA_API_KEY: undefined, AZURE_OPENAI_ENDPOINT: undefined, AZURE_OPENAI_API_KEY: undefined, DEPLOYMENT_NAME: undefined, AZURE_OPENAI_API_VERSION: undefined, OPENAI_API_KEY: undefined, OPENAI_REALTIME_MODEL: undefined, SPEC_AZURE_REALTIME_ENV_FILE: undefined, AZURE_OPENAI_REALTIME_ENDPOINT: undefined, AZURE_OPENAI_REALTIME_API_KEY: undefined, AZURE_OPENAI_REALTIME_DEPLOYMENT: undefined },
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
    server.on("error", reject)
    server.on("exit", (code) => { clearTimeout(timeout); reject(new Error(`Server exited ${code}`)) })
  })
})

test.afterAll(async () => {
  if (server && server.exitCode === null) {
    const exited = new Promise<void>((resolve) => server.once("exit", () => resolve()))
    server.kill("SIGTERM")
    await exited
  }
  if (directory) await rm(directory, { recursive: true, force: true })
})

test.beforeEach(async ({ page, context }) => {
  pageErrors = []
  const record = (error: Error) => pageErrors.push(error.message)
  page.on("pageerror", record)
  context.on("page", (page) => page.on("pageerror", record))
})

test.afterEach(async () => {
  expect(pageErrors).toEqual([])
})

test("real API: history, independent tabs, dirty protection, split panes and reload", async ({ page }, testInfo) => {
  await page.goto(url)
  await expect(page.getByRole("button", { name: "Create file" })).toBeVisible()
  await page.getByRole("textbox", { name: "New filename" }).fill("first.md")
  await page.getByRole("button", { name: "Create file" }).click()
  await page.getByRole("textbox", { name: "Edit first.md" }).fill("# First spec\nBuild a useful tool.")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByRole("status")).toHaveText("Saved first.md")
  await expect(page.getByRole("tab", { name: "Saved files" })).toHaveAttribute("aria-selected", "true")
  await expect(page.getByRole("tabpanel").getByRole("button", { name: /first.md/ })).toBeVisible()
  await page.getByRole("textbox", { name: "New filename" }).fill("second.md")
  await page.getByRole("button", { name: "Create file" }).click()
  await page.getByRole("textbox", { name: "Edit second.md" }).fill("# Second spec\nIndependent buffer.")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByRole("status")).toHaveText("Saved second.md")
  await page.getByRole("navigation", { name: "Editor tabs" }).getByRole("button", { name: "first.md", exact: true }).click()
  await expect(page.getByRole("textbox", { name: "Edit first.md" })).toHaveValue("# First spec\nBuild a useful tool.")
  await page.getByRole("textbox", { name: "Edit first.md" }).fill("Unsaved first spec")
  await page.getByRole("tabpanel").getByRole("button", { name: /first.md/ }).click()
  await expect(page.getByRole("textbox", { name: "Edit first.md" })).toHaveValue("Unsaved first spec")
  page.once("dialog", (dialog) => dialog.dismiss())
  await page.getByRole("button", { name: "Close first.md" }).click()
  await expect(page.getByRole("textbox", { name: "Edit first.md" })).toBeVisible()
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByRole("status")).toHaveText("Saved first.md")
  const editor = await page.getByRole("region", { name: "Spec editing pane" }).boundingBox()
  const output = await page.getByRole("region", { name: "Output and logs pane" }).boundingBox()
  expect(editor!.x + editor!.width).toBeLessThanOrEqual(output!.x + 1)
  await expect(page.getByRole("button", { name: "Save & run" })).toBeDisabled()
  await page.screenshot({ path: testInfo.outputPath("workspace-desktop.png"), fullPage: true })
  await page.reload()
  await expect(page.getByRole("textbox", { name: "Edit first.md" })).toHaveValue("Unsaved first spec")
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.getByRole("textbox", { name: "Edit first.md" })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath("workspace-mobile.png"), fullPage: true })
  await page.getByRole("button", { name: "Close first.md" }).click()
  await page.reload()
  await expect(page.getByRole("heading", { name: "Start with a spec." })).toBeVisible()
  await page.evaluate(() => localStorage.setItem("spec-active-file", "no-longer-exists.md"))
  await page.reload()
  await expect(page.getByRole("heading", { name: "Start with a spec." })).toBeVisible()
  await expect(page.getByRole("alert")).toBeHidden()
  expect(await page.evaluate(() => localStorage.getItem("spec-active-file"))).toBeNull()
})

test.describe("tab reordering", () => {
  const names = ["order-a.md", "order-b.md", "order-c.md"]

  test.beforeEach(async ({ page }) => {
    await page.clock.install()
    await page.clock.pauseAt(new Date(Date.now() + 1000))
    await page.route("**/api/config", (route) => route.fulfill({ json: { execution: true, completion: false } }))
    await page.route("**/api/repository", (route) => route.fulfill({ json: { connected: false, dirty: false, directory: null, model: "test" } }))
    await page.route("**/api/files", (route) => route.fulfill({ json: [...names].reverse().map((name) => ({ name, bytes: 10, modified: 1 })) }))
    await page.route(/\/api\/files\/order-[abc]\.md$/, (route) => {
      expect(route.request().method()).toBe("GET")
      const name = new URL(route.request().url()).pathname.split("/").at(-1)!
      return route.fulfill({ json: { name, content: `Saved ${name}`, revision: "1" } })
    })
    await page.route(/\/api\/files\/order-[abc]\.md\/run$/, (route) => {
      const name = new URL(route.request().url()).pathname.split("/").at(-2)!
      return route.fulfill({ json: { id: name, name, output: `Output ${name}`, status: "completed", truncated: false, recoverable: false, continuable: true } })
    })
    await page.goto(url)
    for (const name of names) {
      await page.getByRole("tabpanel").getByRole("button", { name: new RegExp(name) }).click()
      await page.getByRole("textbox", { name: `Edit ${name}` }).fill(`Unsaved ${name}`)
      await expect(page.getByLabel("Run output")).toHaveText(`Output ${name}`)
      await page.getByLabel("Feedback to build session").fill(`Draft ${name}`)
    }
    await page.getByRole("navigation", { name: "Editor tabs" }).getByRole("button", { name: /^order-b\.md/ }).click()
  })

  test("drags active and inactive tabs both ways, preserving buffers, editor identity, outputs and navigation", async ({ page }) => {
    const nav = page.getByRole("navigation", { name: "Editor tabs" })
    const buttons = nav.locator("button[draggable]")
    const a = buttons.filter({ hasText: "order-a.md" })
    const b = buttons.filter({ hasText: "order-b.md" })
    const c = buttons.filter({ hasText: "order-c.md" })
    const editor = page.getByRole("textbox", { name: "Edit order-b.md" })
    await editor.focus()
    await editor.press("Control+End")
    await editor.pressSequentially(" extra")
    await editor.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(2, 8, "backward"))
    const handles = await page.locator(".editor-input textarea").elementHandles()
    const storage = await page.evaluate(() => JSON.stringify(localStorage))
    const writes: string[] = []
    page.on("request", (request) => { if (request.method() !== "GET") writes.push(request.url()) })
    await b.dragTo(c)
    await expect(buttons).toHaveText(["order-a.md •", "order-c.md •", "order-b.md •"])
    await b.dragTo(a)
    await expect(buttons).toHaveText(["order-b.md •", "order-a.md •", "order-c.md •"])
    await a.dragTo(c)
    await expect(buttons).toHaveText(["order-b.md •", "order-c.md •", "order-a.md •"])
    await expect(b).toHaveAttribute("aria-current", "page")
    await expect(editor).toHaveValue("Unsaved order-b.md extra")
    expect(await editor.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd, node.selectionDirection])).toEqual([2, 8, "backward"])
    for (const handle of handles) expect(await handle.evaluate((node) => node.isConnected)).toBe(true)
    await expect(page.getByLabel("Run output")).toHaveText("Output order-b.md")
    await expect(page.getByLabel("Feedback to build session")).toHaveValue("Draft order-b.md")
    await expect(page.getByRole("tabpanel").locator("strong")).toHaveText([...names].reverse())
    await page.getByRole("tab", { name: /Open tabs/ }).click()
    await expect(page.getByRole("tabpanel").getByRole("button")).toHaveText(["order-b.md •", "order-c.md •", "order-a.md •"])
    expect(await page.evaluate(() => JSON.stringify(localStorage))).toBe(storage)
    expect(writes).toEqual([])
    await editor.press("Control+z")
    await expect(editor).toHaveValue("Unsaved order-b.md")
    await editor.press("Control+Shift+z")
    await expect(editor).toHaveValue("Unsaved order-b.md extra")
    for (const name of ["order-a.md", "order-c.md"]) {
      await buttons.filter({ hasText: name }).click()
      await expect(page.getByRole("textbox", { name: `Edit ${name}` })).toHaveValue(`Unsaved ${name}`)
      await expect(page.getByLabel("Run output")).toHaveText(`Output ${name}`)
      await expect(page.getByLabel("Feedback to build session")).toHaveValue(`Draft ${name}`)
    }
  })

  test("keyboard and narrow-screen move buttons reorder without selecting an inactive tab", async ({ page }) => {
    const buttons = page.getByRole("navigation", { name: "Editor tabs" }).locator("button[draggable]")
    const a = buttons.filter({ hasText: "order-a.md" })
    await expect(page.locator("#tab-order-help")).toContainText("Alt+Left/Right")
    await a.focus()
    await a.press("Alt+ArrowLeft")
    await expect(buttons).toHaveText(names.map((name) => `${name} •`))
    await a.press("Alt+ArrowRight")
    await expect(buttons).toHaveText(["order-b.md •", "order-a.md •", "order-c.md •"])
    await expect(a).toBeFocused()
    await a.press("Alt+ArrowLeft")
    await expect(buttons).toHaveText(names.map((name) => `${name} •`))
    await expect(a).toBeFocused()
    await expect(buttons.filter({ hasText: "order-b.md" })).toHaveAttribute("aria-current", "page")
    await page.setViewportSize({ width: 320, height: 740 })
    const left = page.getByRole("button", { name: "Move active tab left" })
    const right = page.getByRole("button", { name: "Move active tab right" })
    await left.click()
    await expect(buttons).toHaveText(["order-b.md •", "order-a.md •", "order-c.md •"])
    await expect(left).toBeDisabled()
    await right.click()
    await right.click()
    await expect(buttons).toHaveText(["order-a.md •", "order-c.md •", "order-b.md •"])
    await expect(right).toBeDisabled()
    expect((await left.boundingBox())!.height).toBeGreaterThanOrEqual(44)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await expect(page.getByRole("textbox", { name: "Edit order-b.md" })).toHaveValue("Unsaved order-b.md")
    await expect(page.getByLabel("Feedback to build session")).toHaveValue("Draft order-b.md")
  })

  test("self, external and cancelled drops do not reorder and clear drag feedback", async ({ page }) => {
    const nav = page.getByRole("navigation", { name: "Editor tabs" })
    const buttons = nav.locator("button[draggable]")
    const a = buttons.filter({ hasText: "order-a.md" })
    const c = buttons.filter({ hasText: "order-c.md" })
    const transfer = await page.evaluateHandle(() => new DataTransfer())
    await a.dispatchEvent("dragstart", { dataTransfer: transfer })
    await c.dispatchEvent("dragover", { dataTransfer: transfer })
    await expect(nav.locator(".tab-drop-after")).toHaveCount(1)
    await a.dispatchEvent("dragend", { dataTransfer: transfer })
    await expect(nav.locator(".tab-dragging, .tab-drop-after, .tab-drop-before")).toHaveCount(0)
    // A stale transfer after cancellation is not an internal tab drag.
    await c.dispatchEvent("drop", { dataTransfer: transfer })
    await a.dispatchEvent("dragstart", { dataTransfer: transfer })
    await a.dispatchEvent("drop", { dataTransfer: transfer })
    await a.dispatchEvent("dragend", { dataTransfer: transfer })
    const external = await page.evaluateHandle(() => {
      const data = new DataTransfer()
      data.setData("text/plain", "order-a.md")
      data.setData("text/uri-list", "https://example.com/")
      data.items.add(new File(["external"], "order-a.md", { type: "text/plain" }))
      return data
    })
    await c.dispatchEvent("dragover", { dataTransfer: external })
    await c.dispatchEvent("drop", { dataTransfer: external })
    await expect(buttons).toHaveText(names.map((name) => `${name} •`))
    await expect(nav.locator(".tab-dragging, .tab-drop-after, .tab-drop-before")).toHaveCount(0)
    await expect(page.getByRole("textbox", { name: "Edit order-b.md" })).toHaveValue("Unsaved order-b.md")
    await transfer.dispose()
    await external.dispose()
  })
})

test("rainbow theme supports keyboard focus, reduced motion and narrow screens", async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.goto(new URL("/", url).href)
  const tokenInput = page.getByLabel("Server access token")
  await expect(tokenInput).toBeVisible()
  await expect(page.locator(".brand-mark")).toHaveCSS("animation-name", "none")
  await page.keyboard.press("Tab")
  await expect(tokenInput).toBeFocused()
  await expect(tokenInput).toHaveCSS("outline-style", "solid")
  await page.screenshot({ path: testInfo.outputPath("connect-desktop.png"), fullPage: true })
  await page.setViewportSize({ width: 320, height: 740 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath("connect-mobile.png"), fullPage: true })

  await tokenInput.fill(new URLSearchParams(new URL(url).hash.slice(1)).get("token")!)
  await page.getByRole("button", { name: /Open workspace/ }).click()
  await expect(page.getByRole("button", { name: "Create file" })).toBeVisible()
  await expect(page.locator(".brand-mark")).toHaveCSS("animation-name", "none")
  await expect(page.getByRole("heading", { name: "Start with a spec." })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath("empty-workspace-mobile.png"), fullPage: true })

  await page.emulateMedia({ reducedMotion: "no-preference" })
  await expect(page.locator(".brand-mark")).toHaveCSS("animation-name", "spectrum-flow")
})

test("stale writes return conflicts without losing the browser buffer", async ({ page, context }) => {
  await page.goto(url)
  await page.getByRole("textbox", { name: "New filename" }).fill("conflict.md")
  await page.getByRole("button", { name: "Create file" }).click()
  await page.getByRole("textbox", { name: "Edit conflict.md" }).fill("original")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByRole("status")).toHaveText("Saved conflict.md")
  const second = await context.newPage()
  await second.goto(url)
  await second.getByRole("tabpanel").getByRole("button", { name: /conflict.md/ }).click()
  await second.getByRole("textbox", { name: "Edit conflict.md" }).fill("second browser")
  await second.getByRole("button", { name: "Save", exact: true }).click()
  await expect(second.getByRole("status")).toHaveText("Saved conflict.md")
  await page.getByRole("textbox", { name: "Edit conflict.md" }).fill("keep my changes")
  const rejected = page.waitForResponse((response) => response.url().endsWith("/api/files/conflict.md") && response.request().method() === "PUT")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  expect((await rejected).status()).toBe(409)
  await expect(page.getByRole("alert")).toContainText("File changed on disk")
  await expect(page.getByRole("textbox", { name: "Edit conflict.md" })).toHaveValue("keep my changes")
  const downloaded = page.waitForEvent("download")
  await page.getByRole("button", { name: "Download", exact: true }).click()
  const download = await downloaded
  expect(download.suggestedFilename()).toBe("conflict.md")
  expect(await readFile((await download.path())!, "utf8")).toBe("keep my changes")
  expect(await readFile(path.join(directory, "conflict.md"), "utf8")).toBe("second browser")
  await second.close()
})

test("token fragments are removed and manual connections reject invalid tokens and survive reload", async ({ page }) => {
  const token = new URLSearchParams(new URL(url).hash.slice(1)).get("token")!
  await page.goto(url)
  await expect(page.getByRole("button", { name: "Create file" })).toBeVisible()
  expect(await page.evaluate(() => location.hash.length)).toBe(0)
  expect(await page.evaluate((expected) => sessionStorage.getItem("spec-token") === expected, token)).toBe(true)
  await page.evaluate(() => sessionStorage.removeItem("spec-token"))
  await page.reload()
  const input = page.getByLabel("Server access token")
  await expect(input).toHaveValue("")
  expect((await page.request.get(new URL("/api/files", url).href)).status()).toBe(401)
  await input.fill("invalid-token")
  const rejected = page.waitForResponse((response) => response.url().endsWith("/api/config"))
  await page.getByRole("button", { name: /Open workspace/ }).click()
  expect((await rejected).status()).toBe(401)
  await expect(page.getByRole("alert")).toContainText("Paste the access token printed by the Rust server")
  await expect(input).toBeVisible()
  await expect(page.getByRole("button", { name: "Create file" })).toBeHidden()
  await input.fill(token)
  await page.getByRole("button", { name: /Open workspace/ }).click()
  await expect(page.getByRole("button", { name: "Create file" })).toBeVisible()
  await expect(page.getByRole("alert")).toBeHidden()
  expect(await page.evaluate((expected) => sessionStorage.getItem("spec-token") === expected, token)).toBe(true)
  await page.reload()
  await expect(page.getByRole("button", { name: "Create file" })).toBeVisible()
  await expect(input).toBeHidden()
  expect(await page.evaluate(() => location.hash.length)).toBe(0)
})

test("filenames, empty files, filtered navigation, keyboard saves and accepted dirty discard", async ({ page }) => {
  await page.goto(url)
  const filename = page.getByRole("textbox", { name: "New filename" })
  const create = page.getByRole("button", { name: "Create file" })
  const pane = page.getByRole("region", { name: "Spec editing pane" })
  const files = page.getByRole("tabpanel")
  const filter = page.getByRole("textbox", { name: "Filter files" })
  for (const invalid of ["   ", "../escape.md", ".hidden.md", "bad\\name.md", "bad:name.md", "a".repeat(181)]) {
    await filename.fill(invalid)
    await create.click()
    await expect(page.getByRole("alert")).toContainText("Choose a filename without directories, hidden names, or control characters")
    await expect(page.getByRole("navigation", { name: "Editor tabs" }).getByRole("button")).toHaveCount(0)
  }
  await filename.fill("empty.md")
  await create.click()
  await expect(page.getByRole("alert")).toBeHidden()
  await expect(page.getByRole("textbox", { name: "Edit empty.md" })).toHaveValue("")
  await expect(pane.getByText("Unsaved", { exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByRole("status")).toHaveText("Saved empty.md")
  expect(await readFile(path.join(directory, "empty.md"), "utf8")).toBe("")
  await page.getByRole("button", { name: "Close empty.md" }).click()

  await filename.fill("keyboard.md")
  await create.click()
  const editor = page.getByRole("textbox", { name: "Edit keyboard.md" })
  const content = "# Keyboard save\nThese bytes belong on disk.\n"
  await editor.fill(content)
  await filter.fill("EMPTY.MD")
  await expect(files.getByRole("button")).toHaveCount(1)
  await expect(files.getByRole("button", { name: /empty\.md/ })).toBeVisible()
  await page.getByRole("tab", { name: /Open tabs/ }).click()
  await expect(files.getByRole("button")).toHaveCount(0)
  await filter.fill("KEYBOARD.MD")
  await expect(files.getByRole("button")).toHaveCount(1)
  await expect(files.getByRole("button", { name: /^keyboard\.md/ })).toBeVisible()
  await expect(editor).toHaveValue(content)
  await editor.press("Control+s")
  await expect(page.getByRole("status")).toHaveText("Saved keyboard.md")
  await expect(pane.getByText("Saved", { exact: true })).toBeVisible()
  expect(await readFile(path.join(directory, "keyboard.md"), "utf8")).toBe(content)
  await page.getByRole("tab", { name: "Saved files" }).click()
  await expect(files.getByRole("button")).toHaveCount(1)
  await expect(files.getByRole("button", { name: /keyboard\.md/ })).toBeVisible()
  await editor.fill("Discard these unsaved edits")
  await expect(pane.getByText("Unsaved", { exact: true })).toBeVisible()
  const discarded = page.waitForEvent("dialog")
  page.once("dialog", (dialog) => dialog.accept())
  await page.getByRole("button", { name: "Close keyboard.md" }).click()
  expect((await discarded).message()).toBe("Discard unsaved changes to keyboard.md?")
  await expect(editor).toBeHidden()
  expect(await readFile(path.join(directory, "keyboard.md"), "utf8")).toBe(content)
  await files.getByRole("button", { name: /keyboard\.md/ }).click()
  await expect(editor).toHaveValue(content)
  await expect(pane.getByText("Saved", { exact: true })).toBeVisible()
})

test("edits during a real in-flight save retain the later buffer and save again successfully", async ({ page }) => {
  await page.goto(url)
  await page.getByRole("textbox", { name: "New filename" }).fill("inflight.md")
  await page.getByRole("button", { name: "Create file" }).click()
  const editor = page.getByRole("textbox", { name: "Edit inflight.md" })
  const save = page.getByRole("button", { name: "Save", exact: true })
  const pane = page.getByRole("region", { name: "Spec editing pane" })
  const snapshot = "Submitted snapshot"
  const edited = `${snapshot} + later edits`
  await editor.fill(snapshot)
  let release!: () => void
  let fetched!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const submitted = new Promise<void>((resolve) => { fetched = resolve })
  await page.route("**/api/files/inflight.md", async (route) => {
    const response = await route.fetch()
    fetched()
    await gate
    await route.fulfill({ response })
  }, { times: 1 })
  try {
    await save.click()
    await submitted
    await expect(save).toBeDisabled()
    expect(await readFile(path.join(directory, "inflight.md"), "utf8")).toBe(snapshot)
    await editor.press("Control+End")
    await editor.pressSequentially(" + later edits")
  } finally {
    release()
  }
  await expect(page.getByRole("status")).toHaveText("Saved inflight.md")
  await expect(editor).toHaveValue(edited)
  await expect(pane.getByText("Unsaved", { exact: true })).toBeVisible()
  expect(await readFile(path.join(directory, "inflight.md"), "utf8")).toBe(snapshot)
  await save.click()
  await expect(pane.getByText("Saved", { exact: true })).toBeVisible()
  await expect(page.getByRole("alert")).toBeHidden()
  await expect(editor).toHaveValue(edited)
  expect(await readFile(path.join(directory, "inflight.md"), "utf8")).toBe(edited)
})

test.describe("focused sheet autosave", () => {
  let name: string
  let writes: { path: string; body: { content?: string; revision?: string | null } }[]

  test.beforeEach(async ({ page }, testInfo) => {
    name = `autosave-${testInfo.title.replace(/[^a-z0-9]/gi, "-")}.md`
    writes = []
    page.on("request", (request) => {
      if (request.url().includes("/api/") && request.method() !== "GET") writes.push({ path: new URL(request.url()).pathname, body: request.postDataJSON() })
    })
    await page.clock.install()
    await page.clock.pauseAt(new Date(Date.now() + 1000))
    await page.goto(url)
    await page.getByRole("textbox", { name: "New filename" }).fill(name)
    await page.getByRole("button", { name: "Create file" }).click()
  })

  test("coalesces typing and saves to disk without execution", async ({ page }) => {
    const editor = page.getByRole("textbox", { name: `Edit ${name}` })
    await editor.fill("First draft")
    await page.clock.runFor(400)
    await editor.fill("Latest draft")
    await page.clock.runFor(499)
    expect(writes).toEqual([])
    await page.clock.runFor(1)
    await expect(page.getByRole("status")).toHaveText(`Saved ${name}`)
    expect(writes).toEqual([{ path: `/api/files/${name}`, body: { content: "Latest draft", revision: null } }])
    expect(await readFile(path.join(directory, name), "utf8")).toBe("Latest draft")
    await page.clock.runFor(2000)
    expect(writes).toHaveLength(1)
  })

  test("does not create untouched empty sheets or duplicate manual saves", async ({ page }) => {
    await page.clock.runFor(1000)
    expect(writes).toEqual([])
    await page.getByRole("textbox", { name: `Edit ${name}` }).fill("Save now")
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(page.getByRole("status")).toHaveText(`Saved ${name}`)
    await page.clock.runFor(1000)
    expect(writes).toHaveLength(1)
  })

  test("pauses when the window loses focus and resumes on return", async ({ page }) => {
    await page.getByRole("textbox", { name: `Edit ${name}` }).fill("Pending focus")
    await page.clock.runFor(300)
    await page.evaluate(() => window.dispatchEvent(new Event("blur")))
    await page.clock.runFor(1000)
    expect(writes).toEqual([])
    await page.evaluate(() => window.dispatchEvent(new Event("focus")))
    await page.clock.runFor(500)
    await expect(page.getByRole("status")).toHaveText(`Saved ${name}`)
    expect(await readFile(path.join(directory, name), "utf8")).toBe("Pending focus")
  })

  test("saves only the selected sheet and cancels discarded drafts", async ({ page }) => {
    await page.getByRole("textbox", { name: `Edit ${name}` }).fill("Inactive draft")
    const other = `other-${name}`
    await page.getByRole("textbox", { name: "New filename" }).fill(other)
    await page.getByRole("button", { name: "Create file" }).click()
    await page.clock.runFor(1000)
    expect(writes).toEqual([])
    await page.getByRole("navigation", { name: "Editor tabs" }).getByRole("button", { name: `${name} •`, exact: true }).click()
    await page.clock.runFor(500)
    await expect(page.getByRole("status")).toHaveText(`Saved ${name}`)
    await page.getByRole("textbox", { name: `Edit ${name}` }).fill("Discard me")
    page.once("dialog", (dialog) => dialog.accept())
    await page.getByRole("button", { name: `Close ${name}` }).click()
    await page.clock.runFor(1000)
    expect(writes).toHaveLength(1)
    expect(await readFile(path.join(directory, name), "utf8")).toBe("Inactive draft")
  })

  test("serializes in-flight edits using the acknowledged revision", async ({ page }) => {
    const editor = page.getByRole("textbox", { name: `Edit ${name}` })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let fetched!: () => void
    const submitted = new Promise<void>((resolve) => { fetched = resolve })
    await page.route(`**/api/files/${name}`, async (route) => {
      const response = await route.fetch()
      fetched()
      await gate
      await route.fulfill({ response })
    }, { times: 1 })
    await editor.fill("Snapshot")
    await page.clock.runFor(500)
    await submitted
    try {
      await editor.fill("Newer typing")
      await page.clock.runFor(1000)
      expect(writes).toHaveLength(1)
      await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled()
      // A late acknowledgement must not attach to a reopened instance of this file.
      await expect(page.getByRole("button", { name: `Close ${name}` })).toBeDisabled()
    } finally { release() }
    await expect(page.getByRole("status")).toHaveText(`Saved ${name}`)
    await expect(page.getByRole("button", { name: `Close ${name}` })).toBeEnabled()
    await expect(editor).toHaveValue("Newer typing")
    await expect(page.getByRole("region", { name: "Spec editing pane" }).getByText("Unsaved", { exact: true })).toBeVisible()
    await page.clock.runFor(500)
    await expect(page.getByRole("region", { name: "Spec editing pane" }).getByText("Saved", { exact: true })).toBeVisible()
    expect(writes).toHaveLength(2)
    expect(writes[1].body.revision).toEqual(expect.any(String))
    expect(await readFile(path.join(directory, name), "utf8")).toBe("Newer typing")
  })

  test("pauses after a conflict and retains edits until explicit retry", async ({ page }) => {
    const editor = page.getByRole("textbox", { name: `Edit ${name}` })
    await page.route(`**/api/files/${name}`, (route) => route.fulfill({ status: 409, json: { error: "File changed on disk" } }), { times: 1 })
    await editor.fill("Keep this draft")
    await page.clock.runFor(500)
    await expect(page.getByRole("alert")).toContainText("Autosave failed")
    await expect(page.getByRole("status")).toContainText("Autosave paused")
    await editor.fill("Keep newer edits too")
    await page.clock.runFor(2000)
    expect(writes).toHaveLength(1)
    await expect(editor).toHaveValue("Keep newer edits too")
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(page.getByRole("status")).toHaveText(`Saved ${name}`)
    await editor.fill("Autosave works again")
    await page.clock.runFor(500)
    await expect(page.getByRole("region", { name: "Spec editing pane" }).getByText("Saved", { exact: true })).toBeVisible()
    expect(writes).toHaveLength(3)
    expect(await readFile(path.join(directory, name), "utf8")).toBe("Autosave works again")
  })

  test("defers saving while settings replace the sheet", async ({ page }) => {
    await page.getByRole("textbox", { name: `Edit ${name}` }).fill("Settings draft")
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await page.clock.runFor(1000)
    expect(writes).toEqual([])
    await page.getByRole("button", { name: "Back to workspace" }).click()
    await page.clock.runFor(500)
    await expect(page.getByRole("status")).toHaveText(`Saved ${name}`)
  })

  test("never overwrites another writer after a real revision conflict", async ({ page }) => {
    const editor = page.getByRole("textbox", { name: `Edit ${name}` })
    await editor.fill("Original snapshot")
    await page.clock.runFor(500)
    await expect(page.getByRole("status")).toHaveText(`Saved ${name}`)
    const endpoint = new URL(`/api/files/${name}`, url).href
    const headers = { Authorization: `Bearer ${new URLSearchParams(new URL(url).hash.slice(1)).get("token")}` }
    const snapshot = await (await page.request.get(endpoint, { headers })).json()
    expect((await page.request.put(endpoint, { headers, data: { content: "External update", revision: snapshot.revision } })).ok()).toBe(true)
    await editor.fill("Retain my local draft")
    await page.clock.runFor(500)
    await expect(page.getByRole("alert")).toContainText("File changed on disk")
    await expect(page.getByRole("status")).toContainText("Autosave paused")
    await page.clock.runFor(2000)
    expect(writes).toHaveLength(2)
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(page.getByRole("status")).toContainText("Autosave paused")
    await expect(editor).toHaveValue("Retain my local draft")
    expect(await readFile(path.join(directory, name), "utf8")).toBe("External update")
    expect(writes).toHaveLength(3)
  })
})

test.describe("repository save", () => {
  test.beforeEach(async ({ page }) => {
    await page.route("**/api/config", (route) => route.fulfill({ json: { execution: true, completion: false } }))
    await page.route("**/api/repository", (route) => route.fulfill({ json: { connected: true, dirty: true, directory: "/remote/existing-repo", model: "azure/gpt-6-sol" } }))
    await page.route("**/api/files/*/run", (route) => route.fulfill({ json: null }))
    await page.route("**/api/runs", (route) => { throw new Error(`Repository save must not call ${route.request().url()}`) })
  })

  test("offers save only for a connected dirty repository and fails closed on status errors", async ({ page }) => {
    let state = { connected: false, dirty: false, directory: null as string | null, model: "azure/gpt-6-sol" }
    let failed = false
    await page.route("**/api/repository", (route) => route.fulfill(failed ? { status: 502, json: { error: "SSH unavailable" } } : { json: state }))
    await page.clock.install()
    await page.clock.pauseAt(new Date(Date.now() + 1000))
    await page.goto(url)
    const save = page.getByRole("button", { name: "Save repo changes", exact: true })
    await expect(page.locator(".repository-controls")).toContainText("No repository connected")
    await expect(save).toBeHidden()
    state = { ...state, connected: true, directory: "/remote/existing-repo" }
    await page.clock.runFor(5000)
    await expect(page.locator(".repository-controls")).toContainText("No uncommitted changes")
    await expect(save).toBeHidden()
    state.dirty = true
    await page.clock.runFor(5000)
    await expect(save).toBeVisible()
    await expect(save).toBeDisabled()
    await page.getByRole("textbox", { name: "New filename" }).fill("repo-gating.md")
    await page.getByRole("button", { name: "Create file" }).click()
    await page.getByRole("textbox", { name: "Edit repo-gating.md" }).fill("Existing repository workflow context")
    await expect(save).toBeEnabled()
    await page.setViewportSize({ width: 320, height: 740 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    failed = true
    await page.clock.runFor(5000)
    await expect(page.locator(".repository-controls")).toContainText("SSH unavailable")
    await expect(save).toBeHidden()
    failed = false
    await page.clock.runFor(5000)
    await expect(save).toBeEnabled()
    state.dirty = false
    await page.clock.runFor(5000)
    await expect(save).toBeHidden()
  })

  test("confirms the model and workflow, submits saved revision once, and tracks harness completion", async ({ page }) => {
    let submissions = 0
    let finish = false
    let repositoryDirty = true
    const job = { id: "repo-job", name: "repo-save.md", status: "running", output: "Validating repository changes...", truncated: false, recoverable: true }
    await page.route("**/api/repository", (route) => route.fulfill({ json: { connected: true, dirty: repositoryDirty, directory: "/remote/existing-repo", model: "azure/gpt-6-sol" } }))
    await page.route("**/api/repository/save", async (route) => {
      submissions++
      expect(route.request().method()).toBe("POST")
      const input = route.request().postDataJSON()
      expect(input.name).toBe("repo-save.md")
      expect(input.revision).toBeTruthy()
      expect(await readFile(path.join(directory, input.name), "utf8")).toBe("Do not rebuild; save existing edited changes.")
      await route.fulfill({ json: { id: job.id } })
    })
    await page.route("**/api/runs/repo-job", (route) => route.fulfill({ json: finish ? { ...job, status: "completed", output: "Validation passed. Focused commit created.\n[completed]", recoverable: false } : job }))
    await page.goto(url)
    await page.getByRole("textbox", { name: "New filename" }).fill(job.name)
    await page.getByRole("button", { name: "Create file" }).click()
    await page.getByRole("textbox", { name: "Edit repo-save.md" }).fill("Do not rebuild; save existing edited changes.")
    const save = page.getByRole("button", { name: "Save repo changes", exact: true })
    page.once("dialog", async (dialog) => {
      expect(dialog.message()).toContain("azure/gpt-6-sol")
      expect(dialog.message()).toContain("/remote/existing-repo")
      expect(dialog.message()).toContain("focused commits, but no push")
      await dialog.dismiss()
    })
    await save.click()
    expect(submissions).toBe(0)
    page.once("dialog", (dialog) => dialog.accept())
    await save.click()
    await expect(page.getByRole("status")).toContainText("Repository save submitted to azure/gpt-6-sol")
    await expect(save).toBeDisabled()
    await expect(page.getByLabel("Run output")).toContainText("Validating repository changes")
    await expect(page.locator(".output-footer")).toContainText("completion not confirmed")
    expect(submissions).toBe(1)
    repositoryDirty = false
    finish = true
    await expect(page.getByLabel("Run output")).toContainText("Focused commit created")
    await expect(page.locator(".output-footer")).toContainText("Harness: completed")
    await expect(page.locator(".output-footer")).toContainText("CLI success alone does not verify saved changes")
    await expect(save).toBeHidden()
    expect(submissions).toBe(1)
  })

  test("server rejection leaves the spec intact and does not claim repository success", async ({ page }) => {
    await page.route("**/api/repository/save", (route) => route.fulfill({ status: 409, json: { error: "A run is active or its remote status is unresolved for this repository." } }))
    await page.goto(url)
    await page.getByRole("textbox", { name: "New filename" }).fill("repo-conflict.md")
    await page.getByRole("button", { name: "Create file" }).click()
    const editor = page.getByRole("textbox", { name: "Edit repo-conflict.md" })
    await editor.fill("Preserve this spec")
    page.once("dialog", (dialog) => dialog.accept())
    await page.getByRole("button", { name: "Save repo changes", exact: true }).click()
    await expect(page.getByRole("alert")).toContainText("remote status is unresolved")
    await expect(editor).toHaveValue("Preserve this spec")
    await expect(page.getByRole("status")).toHaveText("Saved repo-conflict.md")
    await expect(page.getByLabel("Run output")).not.toContainText("Starting")
  })

  test("completion of an inactive tab's harness unblocks repository saving", async ({ page }) => {
    let finished = false
    const job = { id: "background-job", name: "repo-prior.md", status: "running", output: "Working...", recoverable: true, truncated: false }
    await page.route("**/api/files/repo-prior.md/run", (route) => route.fulfill({ json: job }))
    await page.route("**/api/runs/background-job", (route) => route.fulfill({ json: finished ? { ...job, status: "completed", recoverable: false } : job }))
    await page.goto(url)
    await page.getByRole("textbox", { name: "New filename" }).fill(job.name)
    await page.getByRole("button", { name: "Create file" }).click()
    await page.getByRole("textbox", { name: "Edit repo-prior.md" }).fill("Prior harness")
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(page.getByRole("status")).toHaveText("Saved repo-prior.md")
    await page.reload()
    await expect(page.getByLabel("Run output")).toContainText("Working")
    await page.getByRole("textbox", { name: "New filename" }).fill("repo-next.md")
    await page.getByRole("button", { name: "Create file" }).click()
    await page.getByRole("textbox", { name: "Edit repo-next.md" }).fill("Save edits after the other harness finishes")
    await page.getByRole("button", { name: "Close repo-prior.md" }).click()
    const save = page.getByRole("button", { name: "Save repo changes", exact: true })
    await expect(save).toBeDisabled()
    finished = true
    await expect(save).toBeEnabled()
    await expect(page.getByRole("textbox", { name: "Edit repo-next.md" })).toBeVisible()
  })
})

test.describe("spec line completion shortcut", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(url)
    await page.getByRole("textbox", { name: "New filename" }).fill("markers.md")
    await page.getByRole("button", { name: "Create file" }).click()
  })

  test("bare slash marks and reopens only the current line, preserving indentation, caret and native undo", async ({ page }) => {
    const editor = page.getByRole("textbox", { name: "Edit markers.md" })
    await expect(editor).toHaveAttribute("placeholder", "What should we build?")
    await expect(page.locator("#editor-shortcuts")).toContainText("Alt+/ type /")
    const original = "First\n \t  Build a task\n# Already completed"
    const marked = "First\n \t  # Build a task\n# Already completed"
    const caret = original.indexOf("task") + 2
    await editor.fill(original)
    await editor.evaluate((node: HTMLTextAreaElement, caret) => node.setSelectionRange(caret, caret), caret)
    await editor.press("/")
    await expect(editor).toHaveValue(marked)
    expect(await editor.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd])).toEqual([caret + 2, caret + 2])
    await editor.press("Control+z")
    await expect(editor).toHaveValue(original)
    await editor.press("Control+Shift+z")
    await expect(editor).toHaveValue(marked)
    await editor.evaluate((node: HTMLTextAreaElement, caret) => node.setSelectionRange(caret, caret), caret + 2)
    await editor.press("/")
    await expect(editor).toHaveValue(original)
    expect(await editor.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd])).toEqual([caret, caret])
    await editor.press("Control+z")
    await expect(editor).toHaveValue(marked)
    await editor.press("Control+Shift+z")
    await expect(editor).toHaveValue(original)

    // A caret within indentation stays there; selected text is not replaced.
    await editor.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(7, 7))
    await editor.press("/")
    expect(await editor.evaluate((node: HTMLTextAreaElement) => node.selectionStart)).toBe(7)
    await expect(editor).toHaveValue(marked)
    await editor.evaluate((node: HTMLTextAreaElement, caret) => node.setSelectionRange(caret, caret + 2, "backward"), caret + 2)
    await editor.press("/")
    await expect(editor).toHaveValue(original)
    expect(await editor.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd, node.selectionDirection])).toEqual([caret, caret + 2, "backward"])

    for (const line of ["## Heading", "#tag", "/# Pending", ""]) {
      await editor.fill(line)
      await editor.press("/")
      await expect(editor).toHaveValue(`# ${line}`)
      await editor.press("/")
      await expect(editor).toHaveValue(line)
    }
  })

  test("Alt+slash inserts a literal slash with native undo while other modified keys and IME stay native", async ({ page }) => {
    const editor = page.getByRole("textbox", { name: "Edit markers.md" })
    await editor.fill("path")
    await editor.press("Alt+/")
    await expect(editor).toHaveValue("path/")
    await editor.press("Control+z")
    await expect(editor).toHaveValue("path")
    await editor.press("Control+Shift+z")
    await expect(editor).toHaveValue("path/")
    await editor.press("?")
    await expect(editor).toHaveValue("path/?")
    for (const init of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { isComposing: true }, { keyCode: 229 }]) {
      expect(await editor.evaluate((node, init) => node.dispatchEvent(new KeyboardEvent("keydown", { key: "/", code: "Slash", bubbles: true, cancelable: true, ...init })), init)).toBe(true)
      await expect(editor).toHaveValue("path/?")
    }
    await editor.dispatchEvent("compositionstart", { data: "" })
    await editor.press("/")
    await expect(editor).toHaveValue("path/?/")
    await editor.dispatchEvent("compositionend", { data: "/" })
    await editor.press("/")
    await expect(editor).toHaveValue("# path/?/")
  })

  test("slash types normally in fenced code, including delimiters, and toggles again after a matching closer", async ({ page }) => {
    const editor = page.getByRole("textbox", { name: "Edit markers.md" })
    for (const [opening, closing] of [["```js", "```"], ["  ~~~~", "  ~~~~~"]]) {
      const text = `${opening}\n# code\n${closing}\nPending`
      for (const caret of [0, text.indexOf("# code") + 2, text.indexOf(closing, opening.length)]) {
        await editor.fill(text)
        await editor.evaluate((node: HTMLTextAreaElement, caret) => node.setSelectionRange(caret, caret), caret)
        await editor.press("/")
        await expect(editor).toHaveValue(`${text.slice(0, caret)}/${text.slice(caret)}`)
        await editor.press("Control+z")
        await expect(editor).toHaveValue(text)
      }
      await editor.press("Control+End")
      await editor.press("/")
      await expect(editor).toHaveValue(`${opening}\n# code\n${closing}\n# Pending`)
    }
    for (const text of ["```\n# code", "````\n```\n# code", "~~~\n```\n# code", "```\n``` trailing\n# code"]) {
      await editor.fill(text)
      await editor.press("/")
      await expect(editor).toHaveValue(`${text}/`)
    }
    await editor.fill("Use `inline code`\nPending")
    await editor.press("/")
    await expect(editor).toHaveValue("Use `inline code`\n# Pending")
  })
})

test.describe("trailing completions", () => {
  test.beforeEach(async ({ page }) => {
    await page.route("**/api/config", (route) => route.fulfill({ json: { execution: false, completion: true } }))
    // Every completion is intercepted, including unexpected requests during a failing test.
    await page.route("**/api/completions", (route) => route.fulfill({ json: { suffix: "" } }))
    await page.clock.install()
    await page.clock.pauseAt(new Date(Date.now() + 1000))
    await page.goto(url)
    // A previous completion test may have saved this shared fixture filename.
    await rm(path.join(directory, "completion.md"), { force: true })
    await page.getByRole("textbox", { name: "New filename" }).fill("completion.md")
    await page.getByRole("button", { name: "Create file" }).click()
  })

  test("debounces trailing text for 500ms, accepts one clause with native undo, and dismisses until typing", async ({ page }) => {
    const prefixes: string[] = []
    await page.route("**/api/completions", async (route) => {
      expect(route.request().method()).toBe("POST")
      expect(route.request().headers().authorization).toBe(`Bearer ${new URLSearchParams(new URL(url).hash.slice(1)).get("token")}`)
      prefixes.push(route.request().postDataJSON().prefix)
      await route.fulfill({ json: { suffix: prefixes.length === 1 ? "board," : " files." } })
    })
    const editor = page.getByRole("textbox", { name: "Edit completion.md" })
    const ghost = page.locator(".editor-input:not([inert]) .completion-ghost")
    await expect(page.getByRole("checkbox", { name: "Trailing completions" })).toBeChecked()
    await editor.fill("Build a das")
    await page.clock.runFor(400)
    expect(prefixes).toEqual([])
    await editor.pressSequentially("h")
    await page.clock.runFor(499)
    expect(prefixes).toEqual([])
    await expect(ghost).toHaveText("")
    await page.clock.runFor(1)
    await expect(ghost).toHaveText("board,")
    await expect(ghost).toBeVisible()
    expect(prefixes).toEqual(["Build a dash"])
    await expect(editor).toHaveValue("Build a dash")
    await expect(page.locator(".toolbar")).toContainText("1 lines · 12 bytes")
    await expect(page.locator(".editor-input:not([inert]) .completion-mirror")).toHaveAttribute("aria-hidden", "true")
    await editor.press("Shift+Tab")
    await expect(editor).toBeFocused()
    await expect(editor).toHaveValue("Build a dashboard,")
    await expect(ghost).toHaveText("")
    await page.clock.runFor(1500)
    expect(prefixes).toHaveLength(1)
    await editor.press("Control+z")
    await expect(editor).toHaveValue("Build a dash")
    await editor.press("Control+Shift+z")
    await expect(editor).toHaveValue("Build a dashboard,")
    await editor.pressSequentially(" then sync")
    await page.clock.runFor(500)
    await expect(ghost).toHaveText(" files.")
    expect(prefixes).toEqual(["Build a dash", "Build a dashboard, then sync"])
    await editor.press("Escape")
    await page.getByRole("textbox", { name: "Filter files" }).focus()
    await editor.focus()
    await editor.press("ArrowLeft")
    await editor.press("End")
    await page.clock.runFor(2000)
    await expect(ghost).toHaveText("")
    await expect(editor).toHaveValue("Build a dashboard, then sync")
    expect(prefixes).toHaveLength(2)
    await editor.pressSequentially(" more")
    await page.clock.runFor(500)
    await expect(ghost).toHaveText(" files.")
    expect(prefixes).toEqual(["Build a dash", "Build a dashboard, then sync", "Build a dashboard, then sync more"])
  })

  test("accepts unpunctuated parts once and resumes only after another edit", async ({ page }) => {
    const prefixes: string[] = []
    await page.route("**/api/completions", async (route) => {
      prefixes.push(route.request().postDataJSON().prefix)
      await route.fulfill({ json: { suffix: prefixes.length === 1 ? " a dashboard" : " files" } })
    })
    const editor = page.getByRole("textbox", { name: "Edit completion.md" })
    const ghost = page.locator(".editor-input:not([inert]) .completion-ghost")
    await expect(editor).toHaveValue("")
    await editor.fill("Build")
    await page.clock.runFor(500)
    await expect(ghost).toHaveText(" a dashboard")
    await editor.press("Shift+Tab")
    await expect(editor).toHaveValue("Build a dashboard")
    await page.clock.runFor(1500)
    await expect(ghost).toHaveText("")
    expect(prefixes).toEqual(["Build"])
    await editor.pressSequentially(", then sync")
    await page.clock.runFor(500)
    await expect(ghost).toHaveText(" files")
    await page.getByRole("button", { name: "Accept part", exact: true }).click()
    await expect(editor).toHaveValue("Build a dashboard, then sync files")
    await page.clock.runFor(1500)
    await expect(ghost).toHaveText("")
    expect(prefixes).toEqual(["Build", "Build a dashboard, then sync"])
  })

  test("completes opened CRLF files without changing saved content before acceptance", async ({ page }) => {
    const content = "First line\r\nBuild"
    const normalized = "First line\nBuild"
    const response = await page.request.put(new URL("/api/files/completion-crlf.md", url).href, {
      headers: { Authorization: `Bearer ${new URLSearchParams(new URL(url).hash.slice(1)).get("token")}` },
      data: { content, revision: null },
    })
    expect(response.ok()).toBe(true)
    const prefixes: string[] = []
    await page.route("**/api/completions", async (route) => {
      prefixes.push(route.request().postDataJSON().prefix)
      await route.fulfill({ json: { suffix: " a tool." } })
    })
    await page.getByRole("button", { name: "Refresh file list" }).click()
    await page.getByRole("tabpanel").getByRole("button", { name: /completion-crlf\.md/ }).click()
    const editor = page.getByRole("textbox", { name: "Edit completion-crlf.md" })
    await editor.focus()
    await editor.press("Control+End")
    await page.clock.runFor(500)
    await expect(page.locator(".editor-input:not([inert]) .completion-ghost")).toHaveText(" a tool.")
    expect(prefixes).toEqual([normalized])
    await expect(page.locator(".editor-input:not([inert]) .completion-mirror")).toHaveText(`${normalized} a tool.\n`)
    await expect(page.getByRole("region", { name: "Spec editing pane" }).getByText("Saved", { exact: true })).toBeVisible()
    await editor.press("Control+s")
    await expect(page.getByRole("status")).toHaveText("Saved completion-crlf.md")
    expect(await readFile(path.join(directory, "completion-crlf.md"), "utf8")).toBe(content)
    await editor.press("Shift+Tab")
    await expect(editor).toHaveValue(`${normalized} a tool.`)
    await editor.press("Control+s")
    await expect(page.getByRole("region", { name: "Spec editing pane" }).getByText("Saved", { exact: true })).toBeVisible()
    expect(await readFile(path.join(directory, "completion-crlf.md"), "utf8")).toBe(`${normalized} a tool.`)
  })

  test("ignores responses from before edits, caret movement, and a tab switch", async ({ page }) => {
    const requests: Route[] = []
    await page.route("**/api/completions", (route) => { requests.push(route) })
    const original = page.getByRole("textbox", { name: "Edit completion.md" })
    const ghost = page.locator(".editor-input:not([inert]) .completion-ghost")
    for (const change of ["edit", "caret", "tab"]) {
      await test.step(change, async () => {
        const count = requests.length
        const text = `Build a ${change} draft`
        await original.fill(text)
        await page.clock.runFor(500)
        await expect.poll(() => requests.length).toBe(count + 1)
        let active = original
        if (change === "edit") await original.fill(`${text} again`)
        if (change === "caret") {
          await original.press("ArrowLeft")
          await page.clock.runFor(1000)
          expect(requests).toHaveLength(count + 1)
          await expect(ghost).toHaveText("")
          await original.press("End")
        }
        if (change === "tab") {
          await page.getByRole("textbox", { name: "New filename" }).fill("completion-other.md")
          await page.getByRole("button", { name: "Create file" }).click()
          active = page.getByRole("textbox", { name: "Edit completion-other.md" })
          // Identical buffers ensure a response cannot be validated by text alone.
          await active.fill(text)
        }
        await page.clock.runFor(500)
        await expect.poll(() => requests.length).toBe(count + 2)
        await requests[count + 1].fulfill({ json: { suffix: " fresh," } })
        await expect(ghost).toHaveText(" fresh,")
        await requests[count].fulfill({ json: { suffix: " STALE." } })
        await page.clock.runFor(1000)
        await expect(ghost).toHaveText(" fresh,")
        await expect(active).toHaveValue(change === "edit" ? `${text} again` : text)
        expect(requests).toHaveLength(count + 2)
        if (change === "tab") {
          await page.getByRole("navigation", { name: "Editor tabs" }).getByRole("button", { name: /^completion\.md/ }).click()
          await expect(original).toHaveValue(text)
          await expect(ghost).toHaveText("")
        }
      })
    }
  })

  test("suppresses selections and IME, trails only line ends, and bounds Unicode context", async ({ page }) => {
    const prefixes: string[] = []
    await page.route("**/api/completions", async (route) => {
      prefixes.push(route.request().postDataJSON().prefix)
      await route.fulfill({ json: { suffix: " complete," } })
    })
    const editor = page.getByRole("textbox", { name: "Edit completion.md" })
    const ghost = page.locator(".editor-input:not([inert]) .completion-ghost")
    const text = "First line\nKeep this line"
    await editor.fill(text)
    await editor.press("Shift+ArrowLeft")
    await page.clock.runFor(1000)
    expect(prefixes).toEqual([])
    await expect(ghost).toHaveText("")
    await editor.press("Control+Home")
    await editor.press("ArrowRight")
    await page.clock.runFor(1000)
    expect(prefixes).toEqual([])
    await editor.press("End")
    await page.clock.runFor(500)
    await expect(ghost).toHaveText(" complete,")
    expect(prefixes).toEqual(["First line"])
    await expect(editor).toHaveValue(text)
    await editor.press("Shift+ArrowLeft")
    await expect(ghost).toHaveText("")
    await page.clock.runFor(1000)
    expect(prefixes).toHaveLength(1)

    await editor.press("Control+End")
    await editor.dispatchEvent("compositionstart", { data: "" })
    await editor.pressSequentially(" input")
    await page.clock.runFor(1000)
    await expect(ghost).toHaveText("")
    expect(prefixes).toHaveLength(1)
    await editor.dispatchEvent("compositionend", { data: "input" })
    await page.clock.runFor(500)
    await expect(ghost).toHaveText(" complete,")
    expect(prefixes).toEqual(["First line", `${text} input`])

    const longText = "\u{1F600}".repeat(6000) + " Addx"
    await editor.fill(longText)
    await page.clock.runFor(500)
    await expect.poll(() => prefixes.length).toBe(3)
    expect(prefixes[2]).toBe("\u{1F600}".repeat(1997) + " Addx")
    expect(prefixes[2].length).toBeLessThanOrEqual(4000)
    expect(new TextEncoder().encode(prefixes[2]).length).toBeLessThanOrEqual(16 * 1024)
    await expect(editor).toHaveValue(longText)
  })

  test("turning completions off removes the ghost and suppresses requests across tabs", async ({ page }) => {
    let requests = 0
    await page.route("**/api/completions", async (route) => {
      requests++
      await route.fulfill({ json: { suffix: " safely." } })
    })
    const editor = page.getByRole("textbox", { name: "Edit completion.md" })
    const checkbox = page.getByRole("checkbox", { name: "Trailing completions" })
    await expect(checkbox).toBeEnabled()
    await expect(checkbox).toBeChecked()
    await editor.fill("Build")
    await page.clock.runFor(500)
    await expect(page.locator(".editor-input:not([inert]) .completion-ghost")).toHaveText(" safely.")
    await checkbox.uncheck()
    await expect(page.getByRole("button", { name: "Accept part" })).toBeHidden()
    await editor.fill("Build without suggestions")
    await page.clock.runFor(1500)
    await expect(page.locator(".editor-input:not([inert]) .completion-ghost")).toHaveText("")
    expect(requests).toBe(1)
    await page.getByRole("textbox", { name: "New filename" }).fill("completion-disabled.md")
    await page.getByRole("button", { name: "Create file" }).click()
    await expect(checkbox).not.toBeChecked()
    const second = page.getByRole("textbox", { name: "Edit completion-disabled.md" })
    await second.fill("Another draft")
    await page.clock.runFor(1000)
    expect(requests).toBe(1)
    await checkbox.check()
    await second.focus()
    await page.clock.runFor(500)
    await expect(page.locator(".editor-input:not([inert]) .completion-ghost")).toHaveText(" safely.")
    expect(requests).toBe(2)
  })

  test("unconfigured completion is disabled; Tab spaces and Escape then Tab navigates", async ({ page }) => {
    let requests = 0
    await page.route("**/api/config", (route) => route.fulfill({ json: { execution: false, completion: false } }))
    await page.route("**/api/completions", async (route) => {
      requests++
      await route.fulfill({ json: { suffix: " unexpected." } })
    })
    await page.reload()
    await page.getByRole("textbox", { name: "New filename" }).fill("unconfigured.md")
    await page.getByRole("button", { name: "Create file" }).click()
    const checkbox = page.getByRole("checkbox", { name: "Trailing completions" })
    await expect(checkbox).toBeDisabled()
    await expect(checkbox).not.toBeChecked()
    await expect(page.locator("#completion-help")).toContainText("choose a provider in Settings")
    const editor = page.getByRole("textbox", { name: "Edit unconfigured.md" })
    await editor.fill("Still editable")
    await page.clock.runFor(1500)
    expect(requests).toBe(0)
    await expect(page.locator(".editor-input:not([inert]) .completion-ghost")).toHaveText("")
    await editor.press("Tab")
    await expect(editor).toHaveValue("Still editable  ")
    await expect(editor).toBeFocused()
    await editor.press("Escape")
    await editor.press("Tab")
    await expect(page.getByRole("button", { name: "Download", exact: true })).toBeFocused()
    await expect(editor).toHaveValue("Still editable  ")
  })

  test("mobile ghost is one clipped visual line and Accept part preserves the buffer until clicked", async ({ page }) => {
    const suffix = " a deliberately long suggestion".repeat(20) + ","
    let requests = 0
    await page.route("**/api/completions", async (route) => {
      requests++
      await route.fulfill({ json: { suffix } })
    })
    await page.setViewportSize({ width: 320, height: 740 })
    const editor = page.getByRole("textbox", { name: "Edit completion.md" })
    await editor.fill("Build")
    const before = await editor.evaluate((node: HTMLTextAreaElement) => node.scrollTop)
    await page.clock.runFor(500)
    const ghost = page.locator(".editor-input:not([inert]) .completion-ghost")
    await expect(ghost).toHaveText(suffix)
    await expect(ghost).toHaveCSS("white-space", "pre")
    await expect(page.locator(".editor-input")).toHaveCSS("overflow", "hidden")
    const box = (await ghost.boundingBox())!
    const inputBox = (await editor.boundingBox())!
    expect(box.height).toBeLessThanOrEqual(await editor.evaluate((node) => parseFloat(getComputedStyle(node).lineHeight)))
    expect(box.x + box.width).toBeGreaterThan(inputBox.x + inputBox.width)
    expect(await editor.evaluate((node: HTMLTextAreaElement) => node.scrollTop)).toBe(before)
    expect(await editor.evaluate((node: HTMLTextAreaElement) => node.scrollWidth <= node.clientWidth)).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await expect(editor).toHaveValue("Build")
    const accept = page.getByRole("button", { name: "Accept part", exact: true })
    await accept.scrollIntoViewIfNeeded()
    await expect(accept).toBeInViewport()
    await accept.click()
    await expect(editor).toHaveValue(`Build${suffix}`)
    await expect(editor).toBeFocused()
    await expect(accept).toBeHidden()
    await page.clock.runFor(1000)
    expect(requests).toBe(1)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  })

  test("wrapped and scrolled ghost aligns with text and remains outside saved content", async ({ page }, testInfo) => {
    await page.route("**/api/completions", (route) => route.fulfill({ json: { suffix: "board," } }))
    const editor = page.getByRole("textbox", { name: "Edit completion.md" })
    const content = "Earlier line\n".repeat(40) + "Some wrapping context ".repeat(8) + "dash"
    await editor.fill(content)
    await editor.press("Control+End")
    await page.clock.runFor(500)
    await expect(page.locator(".editor-input:not([inert]) .completion-ghost")).toHaveText("board,")
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 900 })
      // End at an unchanged caret does not scroll it back into view after resize.
      await editor.press("Control+Home")
      await editor.press("Control+End")
      await page.clock.runFor(500)
      await expect(page.locator(".editor-input:not([inert]) .completion-ghost")).toHaveText("board,")
      const alignment = await page.locator(".editor-input:not([inert]) .completion-mirror").evaluate((node) => {
        const prefix = node.firstChild!
        const ghost = node.querySelector(".completion-ghost")!.firstChild!
        const before = document.createRange()
        before.setStart(prefix, prefix.textContent!.length - 1)
        before.setEnd(prefix, prefix.textContent!.length)
        const after = document.createRange()
        after.selectNodeContents(ghost)
        const typed = before.getBoundingClientRect()
        const suggested = after.getBoundingClientRect()
        const viewport = node.getBoundingClientRect()
        return { dy: suggested.y - typed.y, dx: suggested.x - typed.right, scroll: node.scrollTop, top: suggested.top, bottom: suggested.bottom, viewportTop: viewport.top, viewportBottom: viewport.bottom }
      })
      expect(Math.abs(alignment.dy)).toBeLessThanOrEqual(1)
      expect(Math.abs(alignment.dx)).toBeLessThanOrEqual(1)
      expect(alignment.scroll).toBeGreaterThan(0)
      expect(alignment.scroll).toBe(await editor.evaluate((node: HTMLTextAreaElement) => node.scrollTop))
      expect(alignment.top, `ghost top at ${width}px`).toBeGreaterThanOrEqual(alignment.viewportTop)
      expect(alignment.bottom, `ghost bottom at ${width}px`).toBeLessThanOrEqual(alignment.viewportBottom)
      await page.screenshot({ path: testInfo.outputPath(`completion-${width}.png`), fullPage: true })
    }
    await editor.press("Control+s")
    await expect(page.getByRole("status")).toHaveText("Saved completion.md")
    expect(await readFile(path.join(directory, "completion.md"), "utf8")).toBe(content)
    await editor.press("Escape")
  })

  test("provider errors and empty suggestions keep editing and Tab usable, then retry on typing", async ({ page }) => {
    const prefixes: string[] = []
    await page.route("**/api/completions", async (route) => {
      prefixes.push(route.request().postDataJSON().prefix)
      await route.fulfill(prefixes.length === 1
        ? { status: 503, json: { error: "Mock provider unavailable" } }
        : { json: { suffix: prefixes.length === 2 ? "" : " successfully." } })
    })
    const editor = page.getByRole("textbox", { name: "Edit completion.md" })
    const ghost = page.locator(".editor-input:not([inert]) .completion-ghost")
    await editor.fill("Retry")
    await page.clock.runFor(500)
    await expect(page.getByText("Completion unavailable. Continue typing to retry.", { exact: true })).toBeVisible()
    await expect(page.getByRole("alert")).toBeHidden()
    await expect(ghost).toHaveText("")
    await expect(editor).toHaveValue("Retry")
    await page.clock.runFor(2000)
    expect(prefixes).toEqual(["Retry"])
    await editor.pressSequentially(" again")
    await page.clock.runFor(500)
    await expect.poll(() => prefixes.length).toBe(2)
    await expect(page.locator("#completion-help")).toHaveText("One sentence part at a time")
    await expect(ghost).toHaveText("")
    await editor.press("Escape")
    await editor.press("Tab")
    await expect(page.getByRole("button", { name: "Download", exact: true })).toBeFocused()
    await expect(editor).toHaveValue("Retry again")
    await editor.focus()
    await editor.pressSequentially(" now")
    await page.clock.runFor(500)
    await expect(ghost).toHaveText(" successfully.")
    expect(prefixes).toEqual(["Retry", "Retry again", "Retry again now"])
    await expect(editor).toHaveValue("Retry again now")
  })
})

test.describe("session chat popup", () => {
  type ChatRequest = {
    name: string; spec: string; unsaved: boolean
    output: { id: string; status: string; output: string; truncated: boolean } | null
    messages: { role: string; content: string }[]
  }
  const name = "session-chat.md"
  const saved = "Saved spec for session chat."
  let run: { id: string; name: string; status: string; output: string; truncated: boolean; recoverable: boolean }
  let requests: ChatRequest[]
  let logReads: number
  let runReads: number
  let logError: boolean
  let providerError: boolean
  let answer: string

  test.beforeEach(async ({ page, context }) => {
    run = { id: "chat-run-1", name, status: "succeeded", output: "Cached output", truncated: false, recoverable: false }
    requests = []
    logReads = 0
    runReads = 0
    logError = providerError = false
    answer = "First line\n<img src=x onerror=alert('xss')>\n<script>alert('xss')</script>\n" + "unbroken".repeat(80)
    await context.route("**/api/config", (route) => route.fulfill({ json: { execution: true, completion: false, chat: true } }))
    await context.route("**/api/files/*/run", (route) => { runReads++; return route.fulfill({ json: run }) })
    await context.route("**/api/files/*/run/log", (route) => {
      logReads++
      return route.fulfill(logError
        ? { status: 503, json: { error: "Mock log unavailable" } }
        : { json: { ...run, output: `Fresh disk output ${logReads}`, truncated: true } })
    })
    await context.route("**/api/chat", (route) => {
      expect(route.request().method()).toBe("POST")
      expect(route.request().headers().authorization).toBe(`Bearer ${new URLSearchParams(new URL(url).hash.slice(1)).get("token")}`)
      requests.push(route.request().postDataJSON())
      return route.fulfill(providerError
        ? { status: 503, json: { error: "Mock provider unavailable" } }
        : { json: { answer, contextTruncated: true } })
    })
    await page.goto(url)
    await page.getByRole("textbox", { name: "New filename" }).fill(name)
    await page.getByRole("button", { name: "Create file" }).click()
    await page.getByRole("textbox", { name: `Edit ${name}` }).fill(saved)
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(page.getByRole("status")).toHaveText(`Saved ${name}`)
  })

  test("separate authenticated popup polls its pinned dirty spec, refreshes logs and isolates run history", async ({ page, context }) => {
    const editor = page.getByRole("textbox", { name: `Edit ${name}` })
    await editor.fill("Initial dirty spec")
    const opened = page.waitForEvent("popup")
    await page.getByRole("button", { name: "Open session chat" }).click()
    const chat = await opened
    expect(await chat.opener()).toBe(page)
    await expect(chat).toHaveURL(new URL(`/?chat=${name}`, url).href)
    expect(await chat.evaluate(() => sessionStorage.getItem("spec-token"))).toBe(new URLSearchParams(new URL(url).hash.slice(1)).get("token"))
    await expect(chat.getByRole("heading", { name, exact: true })).toBeVisible()
    await expect(chat.getByLabel("Server access token")).toHaveCount(0)
    await expect(chat.getByRole("region", { name: /Spec editing pane|Output and logs pane/ })).toHaveCount(0)
    await expect(chat.getByRole("navigation", { name: "Editor tabs" })).toHaveCount(0)
    await expect(chat.getByRole("textbox")).toHaveCount(1)
    await expect(page.getByRole("log", { name: "Conversation" })).toHaveCount(0)
    await chat.getByText("Inspect current context", { exact: true }).click()
    const details = chat.getByRole("region", { name: "Chat context" })
    await expect(details.locator("pre").first()).toHaveText("Initial dirty spec")
    await expect(details).toContainText("Live editor buffer / unsaved")
    await expect(details.locator("pre").last()).toHaveText("Cached output")
    expect(logReads).toBe(0)

    await editor.fill("Latest dirty spec\nNever saved to disk")
    run = { ...run, output: "Polled session output" }
    await page.getByRole("textbox", { name: "New filename" }).fill("chat-other.md")
    await page.getByRole("button", { name: "Create file" }).click()
    await page.getByRole("textbox", { name: "Edit chat-other.md" }).fill("Other file must not leak")
    await expect(details.locator("pre").first()).toHaveText("Latest dirty spec\nNever saved to disk")
    await expect(details.locator("pre").last()).toHaveText("Polled session output")
    const question = chat.getByRole("textbox", { name: "Your question" })
    const ask = chat.getByRole("button", { name: "Ask", exact: true })
    await question.fill("Explain this run")
    await expect(ask).toBeEnabled()
    await ask.click()
    await expect(question).toHaveValue("")
    expect(requests).toEqual([{
      name, spec: "Latest dirty spec\nNever saved to disk", unsaved: true,
      output: { id: run.id, status: run.status, output: "Fresh disk output 1", truncated: true },
      messages: [{ role: "user", content: "Explain this run" }],
    }])
    const conversation = chat.getByRole("log", { name: "Conversation" })
    const response = conversation.locator(".assistant > div")
    await expect(response).toHaveText(answer, { useInnerText: false })
    expect(await response.textContent()).toBe(answer)
    await expect(response).toHaveCSS("white-space", "pre-wrap")
    await expect(conversation.locator("img, script")).toHaveCount(0)
    await expect(chat.getByText(/The last answer used partial context/)).toBeVisible()
    await chat.getByText("Inspect last answer input", { exact: true }).click()
    await expect(chat.locator(".chat-answer-context pre").last()).toHaveText("Fresh disk output 1")
    await expect(details.locator("pre").last()).toHaveText("Polled session output")
    await expect(chat.locator(".chat-answer-context pre").last()).toHaveText("Fresh disk output 1")

    await question.fill("And next?")
    await ask.click()
    await expect(question).toHaveValue("")
    expect(requests[1].messages).toEqual([
      { role: "user", content: "Explain this run" }, { role: "assistant", content: answer }, { role: "user", content: "And next?" },
    ])
    expect(requests[1].output?.output).toBe("Fresh disk output 2")
    run = { ...run, id: "chat-run-2", status: "failed" }
    await question.fill("Explain the new run")
    await ask.click()
    await expect(question).toHaveValue("")
    expect(requests[2].messages).toEqual([{ role: "user", content: "Explain the new run" }])
    expect(requests[2].output).toEqual({ id: "chat-run-2", status: "failed", output: "Fresh disk output 3", truncated: true })
    expect(logReads).toBe(3)
    await expect(chat.getByRole("status")).toContainText("Earlier conversation was cleared")
    await expect(conversation.locator("article")).toHaveCount(2)
    await expect(conversation.getByText("Explain this run", { exact: true })).toHaveCount(0)
    await expect(page.getByRole("textbox", { name: "Edit chat-other.md" })).toHaveValue("Other file must not leak")
    expect(await readFile(path.join(directory, name), "utf8")).toBe(saved)
    expect(context.pages()).toHaveLength(2)
  })

  test("Enter sends, Shift+Enter adds a line, and IME/repeat/empty input do not submit", async ({ page }) => {
    const opened = page.waitForEvent("popup")
    await page.getByRole("button", { name: "Open session chat" }).click()
    const chat = await opened
    const question = chat.getByRole("textbox", { name: "Your question" })
    await question.press("Enter")
    await question.fill("First line")
    await question.press("Shift+Enter")
    await question.pressSequentially("Second line")
    await expect(question).toHaveValue("First line\nSecond line")
    await question.dispatchEvent("keydown", { key: "Enter", isComposing: true })
    await question.dispatchEvent("keydown", { key: "Enter", keyCode: 229 })
    await question.dispatchEvent("keydown", { key: "Enter", repeat: true })
    expect(requests).toHaveLength(0)
    await question.press("Enter")
    await expect(question).toHaveValue("")
    expect(requests).toHaveLength(1)
    expect(requests[0].messages).toEqual([{ role: "user", content: "First line\nSecond line" }])
  })

  test("Agent.md can be created and edited in chat without overwriting concurrent changes", async ({ page, context }) => {
    const opened = page.waitForEvent("popup")
    await page.getByRole("button", { name: "Open session chat" }).click()
    const chat = await opened
    await chat.getByRole("button", { name: "Edit Agent.md", exact: true }).click()
    const panel = chat.getByRole("region", { name: "Agent.md editor" })
    const editor = panel.getByRole("textbox", { name: "Agent.md content" })
    await expect(panel).toContainText("does not exist yet")
    await editor.fill("# Agent instructions")
    await editor.press("Enter")
    await editor.pressSequentially("Run tests before proposing changes.")
    expect(requests).toHaveLength(0)
    await panel.getByRole("button", { name: "Save Agent.md", exact: true }).click()
    await expect(panel.getByRole("status")).toHaveText("Saved Agent.md in the workspace.")
    expect(await readFile(path.join(directory, "Agent.md"), "utf8")).toBe("# Agent instructions\nRun tests before proposing changes.")
    await chat.reload()
    await chat.getByRole("button", { name: "Edit Agent.md", exact: true }).click()
    await expect(editor).toHaveValue("# Agent instructions\nRun tests before proposing changes.")
    await editor.fill("Revised instructions")
    await panel.getByRole("button", { name: "Save Agent.md", exact: true }).click()
    await expect(panel.getByRole("status")).toHaveText("Saved Agent.md in the workspace.")
    const headers = { Authorization: `Bearer ${new URLSearchParams(new URL(url).hash.slice(1)).get("token")}` }
    const endpoint = new URL("/api/files/Agent.md", url).href
    const current = await (await context.request.get(endpoint, { headers })).json()
    await context.request.put(endpoint, { headers, data: { content: "Concurrent workspace edit", revision: current.revision } })
    await editor.fill("Keep my unsaved draft")
    await panel.getByRole("button", { name: "Save Agent.md", exact: true }).click()
    await expect(panel.getByRole("alert")).toContainText("File changed on disk")
    await expect(editor).toHaveValue("Keep my unsaved draft")
    expect(await readFile(path.join(directory, "Agent.md"), "utf8")).toBe("Concurrent workspace edit")
    chat.once("dialog", (dialog) => dialog.dismiss())
    await panel.getByRole("button", { name: "Reload Agent.md" }).click()
    await expect(editor).toHaveValue("Keep my unsaved draft")
    await chat.getByRole("button", { name: /Hide Agent.md/ }).click()
    await chat.getByRole("button", { name: /Edit Agent.md/ }).click()
    await expect(editor).toHaveValue("Keep my unsaved draft")
    await chat.setViewportSize({ width: 320, height: 740 })
    expect(await chat.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await panel.getByRole("button", { name: "Save Agent.md", exact: true }).scrollIntoViewIfNeeded()
    await expect(panel.getByRole("button", { name: "Save Agent.md", exact: true })).toBeInViewport()
    chat.once("dialog", (dialog) => dialog.accept())
    await panel.getByRole("button", { name: "Reload Agent.md" }).click()
    await expect(editor).toHaveValue("Concurrent workspace edit")
    expect(await readFile(path.join(directory, name), "utf8")).toBe(saved)
  })

  test("Agent.md load failures cannot be mistaken for a new file", async ({ page, context }) => {
    await context.route("**/api/files/Agent.md", (route) => route.fulfill({ status: 503, json: { error: "Disk unavailable" } }))
    const opened = page.waitForEvent("popup")
    await page.getByRole("button", { name: "Open session chat" }).click()
    const chat = await opened
    await chat.getByRole("button", { name: "Edit Agent.md", exact: true }).click()
    const panel = chat.getByRole("region", { name: "Agent.md editor" })
    await expect(panel.getByRole("alert")).toHaveText("Disk unavailable")
    await expect(panel.getByRole("button", { name: "Save Agent.md", exact: true })).toBeDisabled()
    await expect(panel.getByRole("textbox")).toHaveCount(0)
  })

  test("failed logs use disclosed file-only context without run history", async ({ page }) => {
    const opened = page.waitForEvent("popup")
    await page.getByRole("button", { name: "Open session chat" }).click()
    const chat = await opened
    const question = chat.getByRole("textbox", { name: "Your question" })
    await question.fill("A run-specific question")
    await question.press("Enter")
    await expect(question).toHaveValue("")
    logError = true
    await question.fill("Explain just the file")
    await question.press("Enter")
    await expect(question).toHaveValue("")
    expect(requests[1].output).toBeNull()
    expect(requests[1].messages).toEqual([{ role: "user", content: "Explain just the file" }])
    await expect(chat.getByText(/Last answer: Session output unavailable/)).toBeVisible()
    await expect(chat.getByRole("log").locator("article")).toHaveCount(2)
    logError = false
    await question.fill("Now check the run")
    await question.press("Enter")
    await expect(question).toHaveValue("")
    expect(requests[2].output?.id).toBe(run.id)
    expect(requests[2].messages).toEqual([{ role: "user", content: "Now check the run" }])
  })

  test("failed provider requests retain the question and retry without duplicating history", async ({ page }) => {
    const opened = page.waitForEvent("popup")
    await page.getByRole("button", { name: "Open session chat" }).click()
    const chat = await opened
    const question = chat.getByRole("textbox", { name: "Your question" })
    const ask = chat.getByRole("button", { name: "Ask", exact: true })
    await question.fill("A successful question")
    await ask.click()
    await expect(question).toHaveValue("")
    providerError = true
    await question.fill("Keep this question for retry")
    await ask.click()
    await expect(question).toBeEnabled()
    await expect(question).toHaveValue("Keep this question for retry")
    expect(logReads).toBe(2)
    expect(requests).toHaveLength(2)
    await expect(chat.getByRole("log").locator("article")).toHaveCount(2)
    await expect(chat.getByRole("alert")).toHaveText("Mock provider unavailable")
    providerError = false
    await ask.click()
    await expect(question).toHaveValue("")
    expect(requests).toHaveLength(3)
    expect(requests[2].messages).toEqual([
      { role: "user", content: "A successful question" }, { role: "assistant", content: answer },
      { role: "user", content: "Keep this question for retry" },
    ])
    expect(requests[1].messages).toEqual(requests[2].messages)
    expect(requests[2].output?.output).toBe("Fresh disk output 3")
    expect(logReads).toBe(3)
    await expect(chat.getByRole("log").locator("article")).toHaveCount(4)
  })

  test("missing chat configuration leaves context readable and allows drafting without sending", async ({ page, context }) => {
    await context.route("**/api/config", (route) => route.fulfill({ json: { execution: true, completion: false, chat: false } }))
    const opened = page.waitForEvent("popup")
    await page.getByRole("button", { name: "Open session chat" }).click()
    const chat = await opened
    await expect(chat.getByText(/AI chat is not configured/)).toBeVisible()
    const ask = chat.getByRole("button", { name: "Ask", exact: true })
    const question = chat.getByRole("textbox", { name: "Your question" })
    await expect(ask).toBeDisabled()
    await question.fill("Keep this question while chat is unavailable")
    await expect(chat.getByRole("button", { name: "Check availability", exact: true })).toBeEnabled()
    await expect(ask).toHaveCount(0)
    await question.press("Enter")
    await expect(question).toHaveValue("Keep this question while chat is unavailable")
    await chat.getByText("Inspect current context", { exact: true }).click()
    await expect(chat.getByRole("region", { name: "Chat context" }).locator("pre").first()).toHaveText(saved)
    expect(requests).toEqual([])
    expect(logReads).toBe(0)
  })

  test("workspace reload reconnects the existing popup to live drafts", async ({ page, context }) => {
    const opened = page.waitForEvent("popup")
    await page.getByRole("button", { name: "Open session chat" }).click()
    const chat = await opened
    await expect(chat.getByRole("region", { name: "Chat context" })).toContainText("Live editor buffer")
    await page.reload()
    // Keep this regression about live unsaved context, before the autosave deadline.
    await page.clock.install()
    await page.clock.pauseAt(new Date(Date.now() + 1000))
    await page.getByRole("textbox", { name: `Edit ${name}` }).fill("Draft after workspace reload")
    await chat.getByText("Inspect current context", { exact: true }).click()
    await expect(chat.getByRole("region", { name: "Chat context" }).locator("pre").first()).toHaveText("Draft after workspace reload")
    await page.getByRole("button", { name: "Open session chat" }).click()
    expect(context.pages()).toHaveLength(2)
    await chat.getByRole("textbox", { name: "Your question" }).fill("Read the reconnected draft")
    await chat.getByRole("button", { name: "Ask", exact: true }).click()
    await expect(chat.getByRole("textbox", { name: "Your question" })).toHaveValue("")
    expect(requests[0].spec).toBe("Draft after workspace reload")
    expect(requests[0].unsaved).toBe(true)
  })

  test("closed opener and standalone reload use saved context without execution and fit mobile", async ({ page, context }) => {
    await context.route("**/api/config", (route) => route.fulfill({ json: { execution: false, completion: false, chat: true } }))
    let runRequests = 0
    await context.route("**/api/files/*/run{,/log}", (route) => { runRequests++; return route.fulfill({ json: null }) })
    await page.getByRole("textbox", { name: `Edit ${name}` }).fill("Unsaved opener text must not survive its closure")
    const opened = page.waitForEvent("popup")
    await page.getByRole("button", { name: "Open session chat" }).click()
    const chat = await opened
    await chat.setViewportSize({ width: 320, height: 740 })
    const details = chat.getByRole("region", { name: "Chat context" })
    await expect(details).toContainText("Live editor buffer / unsaved")
    await page.close()
    await expect(details).toContainText("Saved file (editor unavailable) / saved")
    await chat.reload()
    await expect(details).toContainText("Saved file (editor unavailable) / saved")
    await expect(chat).toHaveURL(new URL(`/?chat=${name}`, url).href)
    await chat.getByText("Inspect current context", { exact: true }).click()
    await expect(details.locator("pre").first()).toHaveText(saved)
    await expect(details).toContainText("No associated run output")
    await chat.getByRole("textbox", { name: "Your question" }).fill("Explain saved spec")
    await chat.getByRole("button", { name: "Ask", exact: true }).click()
    await expect(chat.getByRole("textbox", { name: "Your question" })).toHaveValue("")
    expect(requests).toEqual([{ name, spec: saved, unsaved: false, output: null, messages: [{ role: "user", content: "Explain saved spec" }] }])
    expect(runRequests).toBe(0)
    expect(logReads).toBe(0)
    await expect(chat.getByRole("log").locator(".assistant > div")).toHaveText(answer)
    expect(await chat.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await chat.getByRole("button", { name: "Ask", exact: true }).scrollIntoViewIfNeeded()
    await expect(chat.getByRole("button", { name: "Ask", exact: true })).toBeInViewport()
  })
})
