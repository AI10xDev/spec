import "./retirement-guard"
import { blockPerformancePopup } from "./inline-performance-fixture"
import { test, expect, type BrowserContext, type Page } from "@playwright/test"
import { createServer, type ViteDevServer } from "vite"
import type { Output } from "../src/tabs"

// Mocked APIs exercise the real frontend without Rust, provider calls or builds.
// Promoted from planning/editor-chat.spec.ts; planning evidence is kept unchanged.
let server: ViteDevServer
let url: string
const name = "ux-probe.md"
const otherName = "other-spec.md"
const revision = "fixture-revision"

test.beforeAll(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0 } })
  await server.listen()
  url = server.resolvedUrls!.local[0]
})
test.afterAll(async () => { await server?.close() })

async function fixture(context: BrowserContext, page: Page, options: { execution?: boolean; chat?: boolean; completion?: boolean; logError?: boolean; empty?: boolean; twoSpecs?: boolean; output?: Output } = {}) {
  const state = { content: "  Build a tool", output: options.output ?? null, requests: [] as Record<string, unknown>[], logs: 0, fileWrites: 0, mutations: [] as string[], unexpected: [] as string[] }
  await context.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname
    const method = route.request().method()
    if (method !== "GET" && path !== "/api/chat" && path !== "/api/completions") state.mutations.push(`${method} ${path}`)
    if (path === "/api/maintenance/sessions" && method === "GET") return route.fulfill({ json: { session: null, source: null, publication: "per_milestone_review", usage: null } })
    if (path === "/api/config") return route.fulfill({ json: { execution: options.execution ?? false, chat: options.chat ?? true, completion: options.completion ?? false, realtime: false, azureRealtime: false } })
    if (path === "/api/files") return route.fulfill({ json: (options.empty ? [] : options.twoSpecs ? [name, otherName] : [name]).map(name => ({ name, bytes: 14, modified: 1 })) })
    if (options.twoSpecs && path === `/api/files/${otherName}` && method === "GET") return route.fulfill({ json: { name: otherName, content: "Second saved spec", revision: "other-revision" } })
    if (path === `/api/files/${name}`) {
      if (method === "PUT") { state.fileWrites++; state.content = route.request().postDataJSON().content }
      return route.fulfill({ json: { name, content: state.content, revision } })
    }
    if (path === `/api/files/${name}/run/log`) {
      state.logs++
      return options.logError
        ? route.fulfill({ status: 503, json: { error: "Mock log unavailable" } })
        : route.fulfill({ json: state.output })
    }
    if (path === `/api/files/${name}/run` && method === "GET") return route.fulfill({ json: state.output })
    if (options.twoSpecs && path === `/api/files/${otherName}/run` && method === "GET") return route.fulfill({ json: null })
    if (state.output && path === `/api/runs/${state.output.id}` && method === "GET") return route.fulfill({ json: state.output })
    if (path === "/api/queued-builds") return route.fulfill({ json: [] })
    if (path === "/api/repository") return route.fulfill({ json: { connected: false, dirty: false, directory: null, model: "fixture" } })
    if (path === "/api/completions") return route.fulfill({ json: { suffix: " next" } })
    if (path === "/api/chat") {
      expect(method).toBe("POST")
      expect(route.request().headers().authorization).toBe("Bearer builder-probe-not-a-secret")
      state.requests.push(route.request().postDataJSON())
      return route.fulfill({ json: { answer: "Mock assistant answer", contextTruncated: false } })
    }
    // Never proxy unexpected API requests to a backend or start real work.
    state.unexpected.push(`${method} ${path}`)
    return route.fulfill({ status: 400, json: { error: `Unexpected mock route: ${method} ${path}` } })
  })
  await page.goto(`${url}#token=builder-probe-not-a-secret`)
  await expect(page.getByRole("button", { name: "Create file" })).toBeVisible()
  if (!options.empty) {
    await page.getByRole("tabpanel").getByRole("button", { name: new RegExp(name) }).click()
    await expect(page.getByRole("textbox", { name: `Edit ${name}` })).toHaveValue(state.content)
  }
  return state
}

async function openChat(page: Page) {
  const popup = page.waitForEvent("popup")
  await page.getByRole("button", { name: "Open session chat", exact: true }).click()
  const chat = await popup
  await expect(chat.getByRole("textbox", { name: "Your question" })).toBeVisible()
  return chat
}

test("Tab inserts two-column soft spacing without leaving the spec editor", async ({ page, context }) => {
  await fixture(context, page)
  const editor = page.getByRole("textbox", { name: `Edit ${name}` })
  await editor.fill("Task")
  await editor.press("Home")
  await editor.press("Tab")
  await expect(editor).toHaveValue("  Task")
  await expect(editor).toBeFocused()
})

test("Shift+Enter copies indentation in a single undoable edit", async ({ page, context }) => {
  await fixture(context, page)
  const editor = page.getByRole("textbox", { name: `Edit ${name}` })
  await editor.press("Control+End")
  await editor.press("Shift+Enter")
  await expect(editor).toHaveValue("  Build a tool\n  ")
  await expect(editor).toBeFocused()
  await editor.press("Control+z")
  await expect(editor).toHaveValue("  Build a tool")
  await editor.press("Control+Shift+z")
  await expect(editor).toHaveValue("  Build a tool\n  ")
})

test("preserve: session chat is not launched without a selected file", async ({ page, context }) => {
  const state = await fixture(context, page, { empty: true })
  await expect(page.getByRole("button", { name: "Open session chat", exact: true })).toHaveCount(0)
  expect(context.pages()).toHaveLength(1)
  expect(state.requests).toHaveLength(0)
  expect(state.unexpected).toEqual([])
})

for (const execution of [false, true]) {
  test(`existing: selected spec chats without a run, execution=${execution}`, async ({ page, context }) => {
    const state = await fixture(context, page, { execution })
    const chat = await openChat(page)
    await chat.getByRole("textbox", { name: "Your question" }).fill("Explain the spec")
    await chat.getByRole("button", { name: "Ask", exact: true }).click()
    await expect(chat.locator(".assistant")).toContainText("Mock assistant answer")
    expect(state.requests).toHaveLength(1)
    expect(state.requests[0]).toMatchObject({ name, spec: state.content, output: null })
    expect(state.logs).toBe(execution ? 1 : 0)
  })
}

for (const unsaved of [false, true]) {
  test(`chat without a build works when randomUUID is unavailable, unsaved=${unsaved}`, async ({ page, context }) => {
    // Non-local HTTP pages and older browsers need not expose randomUUID.
    // Emulate that capability boundary without transmitting any real credentials.
    await context.addInitScript(() => Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true }))
    const state = await fixture(context, page, { empty: unsaved, execution: true })
    if (unsaved) {
      await page.clock.install()
      await page.clock.pauseAt(new Date(Date.now() + 1000))
      await page.getByRole("textbox", { name: "New filename" }).fill(name)
      await page.getByRole("button", { name: "Create file" }).click()
      await page.getByRole("textbox", { name: `Edit ${name}` }).fill("Unsaved context without a build")
    }
    const chat = await openChat(page)
    expect(await chat.evaluate(() => typeof crypto.randomUUID)).toBe("undefined")
    const question = chat.getByRole("textbox", { name: "Your question" })
    await question.fill("Discuss this file without starting a build")
    await question.press("Enter")
    await expect(chat.locator(".assistant")).toContainText("Mock assistant answer")
    await expect(chat.getByRole("region", { name: "Chat context" })).toContainText("Live editor buffer")
    expect(state.requests[0]).toMatchObject({ name, spec: unsaved ? "Unsaved context without a build" : state.content, unsaved, output: null })
    expect(state.fileWrites).toBe(0)
    expect(state.logs).toBe(unsaved ? 0 : 1)
    expect(state.unexpected).toEqual([])
  })
}

test("failed log refresh permits file-bound spec-only chat with a disclosure", async ({ page, context }) => {
  const state = await fixture(context, page, { execution: true, logError: true })
  const chat = await openChat(page)
  const question = chat.getByRole("textbox", { name: "Your question" })
  await question.fill("Explain this file without its session output")
  await chat.getByRole("button", { name: "Ask", exact: true }).click()
  await expect(chat.locator(".assistant")).toContainText("Mock assistant answer")
  await expect(chat.getByRole("region", { name: "Chat context" })).toContainText(/output.*unavailable|unavailable.*output/i)
  await expect(question).toHaveValue("")
  expect(state.logs).toBe(1)
  expect(state.requests).toHaveLength(1)
  expect(state.requests[0]).toMatchObject({ name, spec: state.content, output: null })
  expect(state.unexpected).toEqual([])
})

test("unavailable local chat accepts a draft without sending it", async ({ page, context }) => {
  const state = await fixture(context, page, { chat: false })
  const chat = await openChat(page)
  await expect(chat.getByText(/AI chat is not configured/)).toBeVisible()
  await expect(chat.getByText(/automatically checks your local OpenCode provider and model/)).toBeVisible()
  const question = chat.getByRole("textbox", { name: "Your question" })
  const draft = "What does this spec say?"
  await question.click({ timeout: 5000 })
  await chat.keyboard.type(draft)
  await expect(question).toHaveValue(draft)
  await expect(chat.getByRole("button", { name: "Ask", exact: true })).toBeDisabled()
  await question.press("Enter")
  await expect(question).toHaveValue(draft)
  await expect(chat.locator(".assistant")).toHaveCount(0)
  expect(state.requests).toHaveLength(0)
})

test("remote build chat sends fresh live logs without inline completion or mutations", async ({ page, context }) => {
  const output: Output = { id: "remote-build-run", name, status: "running", output: "Builder started", truncated: false, recoverable: true }
  const state = await fixture(context, page, { execution: true, chat: true, completion: false, output })
  const chat = await openChat(page)
  const chatContext = chat.getByRole("region", { name: "Chat context" })
  await expect(chatContext).toContainText(output.id)
  await expect(chat.locator(".badge")).toHaveText("running")
  await expect(chatContext).toContainText("Unless saved workspace Settings override it")
  await expect(chatContext).toContainText("remote build host's Azure Astra provider")
  await expect(chatContext).toContainText("read-only with no tools")
  await expect(page.getByRole("checkbox", { name: "Trailing completions" })).toBeDisabled()
  await expect(page.getByRole("checkbox", { name: "Trailing completions" })).not.toBeChecked()
  state.output = { ...output, status: "completed", output: "Builder finished: smoke checks passed; awaiting approval." }
  await chat.getByRole("textbox", { name: "Your question" }).fill("What do the live build logs say?")
  await chat.getByRole("button", { name: "Ask", exact: true }).click()
  await expect(chat.locator(".assistant")).toContainText("Mock assistant answer")
  expect(state.logs).toBe(1)
  expect(state.requests).toEqual([{
    name, spec: state.content, unsaved: false,
    output: { id: output.id, status: "completed", output: state.output.output, truncated: false },
    messages: [{ role: "user", content: "What do the live build logs say?" }],
  }])
  await chat.getByText("Inspect last answer input", { exact: true }).click()
  await expect(chat.locator(".chat-answer-context")).toContainText("completed")
  await expect(chat.locator(".chat-answer-context pre").last()).toHaveText(state.output.output)
  expect(state.fileWrites).toBe(0)
  expect(state.mutations).toEqual([])
  expect(state.unexpected).toEqual([])
})

test("unavailable remote chat directs setup to the build host without a session ID prompt", async ({ page, context }) => {
  const state = await fixture(context, page, { execution: true, chat: false, completion: false })
  const chat = await openChat(page)
  const warning = chat.getByText(/AI chat is not configured/)
  await expect(warning).toContainText("remote chat is not configured")
  await expect(warning).toContainText("build host's Azure configuration for azure/gpt-6.3-astra, azure/gpt-6.2-astra, or legacy azure/gpt-6-astra")
  await expect(warning).toContainText("no session ID is needed")
  await expect(warning).toContainText("return to this window to refresh chat availability")
  await expect(warning).toContainText("rechecks availability periodically while visible")
  await expect(warning).toContainText("Remote failures do not fall back to local AI")
  await expect(chat.getByRole("region", { name: "Chat context" })).toContainText("saving an execution profile blocks staged builds")
  const question = chat.getByRole("textbox", { name: "Your question" })
  const ask = chat.getByRole("button", { name: "Ask", exact: true })
  const draft = "What did the remote build do?"
  await question.click({ timeout: 5000 })
  await chat.keyboard.type(draft)
  await expect(question).toHaveValue(draft)
  await expect(chat.getByRole("button", { name: "Check availability", exact: true })).toBeEnabled()
  await expect(ask).toHaveCount(0)
  await question.press("Enter")
  await expect(question).toHaveValue(draft)
  await expect(chat.locator(".assistant")).toHaveCount(0)
  await expect(chat.getByRole("textbox", { name: /session.*id/i })).toHaveCount(0)
  await expect(chat.getByText(/SPEC_OPENCODE_SESSION_ID|Choose a provider in workspace Settings/)).toHaveCount(0)
  expect(state.requests).toHaveLength(0)
  expect(state.mutations).toEqual([])
  expect(state.unexpected).toEqual([])
  // Returning after a host-side fix refreshes capabilities without a Settings save.
  await context.route("**/api/config", (route) => route.fulfill({ json: { execution: true, chat: true, completion: false, realtime: false, azureRealtime: false } }))
  await chat.evaluate(() => window.dispatchEvent(new Event("focus")))
  await expect(ask).toBeEnabled()
  await expect(warning).toHaveCount(0)
  await expect(question).toHaveValue(draft)
  expect(state.requests).toHaveLength(0)
  await question.press("Enter")
  await expect(chat.locator(".assistant")).toHaveCount(1)
  await expect(chat.locator(".assistant")).toContainText("Mock assistant answer")
  expect(state.requests).toHaveLength(1)
  expect(state.requests[0]).toMatchObject({ messages: [{ role: "user", content: draft }] })
  expect(state.mutations).toEqual([])
})

test("remote chat recovers after a cached unavailable focus check without a second focus", async ({ page, context }) => {
  const state = await fixture(context, page, { execution: true, chat: false })
  const chat = await openChat(page)
  const warning = chat.getByText(/AI chat is not configured/)
  await expect(warning).toContainText("remote chat is not configured or is unavailable")
  const question = chat.getByRole("textbox", { name: "Your question" })
  const ask = chat.getByRole("button", { name: "Ask", exact: true })
  const draft = "Keep this draft through recovery"
  await question.fill(draft)
  let checks = 0
  await chat.route("**/api/config", route => route.fulfill({ json: {
    execution: true, chat: ++checks > 1, completion: false, realtime: false, azureRealtime: false,
  } }))
  const resumed = chat.waitForResponse(r => new URL(r.url()).pathname === "/api/config")
  await chat.evaluate(() => window.dispatchEvent(new Event("focus")))
  expect(await (await resumed).json()).toMatchObject({ chat: false })
  await expect(chat.getByRole("button", { name: "Check availability", exact: true })).toBeEnabled()
  await expect(ask).toHaveCount(0)
  await expect(ask).toBeEnabled({ timeout: 12000 })
  await expect(warning).toHaveCount(0)
  await expect(question).toHaveValue(draft)
  expect(state.requests).toHaveLength(0)
  await ask.click()
  await expect(chat.locator(".assistant")).toContainText("Mock assistant answer")
  expect(state.requests).toHaveLength(1)
  expect(state.mutations).toEqual([])
  expect(state.unexpected).toEqual([])
})

const isConfig = (request: { url(): string }) => new URL(request.url()).pathname === "/api/config"
const remoteConfig = (chat: boolean) => ({ execution: true, chat, completion: false, realtime: false, azureRealtime: false })

test("manual remote chat availability checks preserve the draft and never send it", async ({ page, context }) => {
  const state = await fixture(context, page, { execution: true, chat: false })
  await page.clock.install()
  await page.clock.pauseAt(new Date(Date.now() + 1000))
  const chat = await openChat(page)
  const question = chat.getByRole("textbox", { name: "Your question" })
  const ask = chat.getByRole("button", { name: "Ask", exact: true })
  const check = chat.getByRole("button", { name: "Check availability", exact: true })
  const warning = chat.getByText(/AI chat is not configured/)
  await expect(warning).toBeVisible()
  await expect(ask).toBeDisabled()
  await expect(check).toHaveCount(0)
  await question.fill("Keep this draft")
  await expect(check).toBeEnabled({ timeout: 2000 })
  await expect(ask).toHaveCount(0)

  let checks = 0
  let release!: () => Promise<void>
  await chat.route("**/api/config", route => {
    expect(route.request().method()).toBe("GET")
    if (++checks === 1) {
      release = () => route.fulfill({ json: remoteConfig(false) })
      return
    }
    if (checks === 2) return route.fulfill({ status: 503, json: { error: "Mock config unavailable" } })
    return route.fulfill({ json: remoteConfig(true) })
  })
  await question.press("Enter")
  expect(checks).toBe(0)
  await check.click()
  await expect.poll(() => checks).toBe(1)
  await expect(chat.getByRole("button", { name: "Checking…", exact: true })).toBeDisabled()
  await expect(question).toHaveValue("Keep this draft")
  await question.fill("Keep this edited draft")
  await chat.evaluate(() => window.dispatchEvent(new Event("online")))
  // A resume event and the original retry timer must not start another read.
  await chat.clock.fastForward(5500)
  expect(checks).toBe(1)
  await release()
  await expect(chat.getByRole("status")).toHaveText(/still unavailable/)
  await expect(check).toBeEnabled()
  await expect(question).toHaveValue("Keep this edited draft")
  expect(state.requests).toHaveLength(0)

  await check.click()
  await expect(chat.getByRole("status")).toHaveText(/could not check/i)
  await expect(check).toBeEnabled()
  await expect(question).toHaveValue("Keep this edited draft")
  await check.click()
  await expect(ask).toBeEnabled()
  await expect(warning).toHaveCount(0)
  await expect(question).toHaveValue("Keep this edited draft")
  expect(checks).toBe(3)
  expect(state.requests).toHaveLength(0)
  await ask.click()
  await expect(chat.locator(".assistant")).toContainText("Mock assistant answer")
  expect(state.requests).toHaveLength(1)
  expect(state.requests[0]).toMatchObject({ messages: [{ role: "user", content: "Keep this edited draft" }] })
  expect(state.mutations).toEqual([])
  expect(state.unexpected).toEqual([])
})

test("persistent remote chat outage backs off without overlapping reads or sending the draft", async ({ page, context }) => {
  const state = await fixture(context, page, { execution: true, chat: false })
  await page.clock.install()
  await page.clock.pauseAt(new Date(Date.now() + 1000))
  const chat = await openChat(page)
  const question = chat.getByRole("textbox", { name: "Your question" })
  const check = chat.getByRole("button", { name: "Check availability", exact: true })
  await question.fill("Keep this during the outage")

  let checks = 0
  let release!: () => Promise<void>
  await chat.route("**/api/config", route => {
    if (++checks > 1) return route.fulfill({ json: remoteConfig(false) })
    release = () => route.fulfill({ json: remoteConfig(false) })
  })
  await chat.clock.fastForward(4999)
  expect(checks).toBe(0)
  await chat.clock.fastForward(1)
  await expect.poll(() => checks).toBe(1)
  // Manual checks join an already-running automatic request.
  await check.click()
  await expect(chat.getByRole("button", { name: "Checking…", exact: true })).toBeDisabled()
  await chat.evaluate(() => {
    window.dispatchEvent(new Event("focus"))
    window.dispatchEvent(new Event("online"))
  })
  await chat.clock.fastForward(40_000)
  expect(checks).toBe(1)
  const first = chat.waitForResponse(isConfig)
  await release()
  await (await first).finished()
  await expect(chat.getByRole("status")).toHaveText(/still unavailable/)

  for (const [i, delay] of [10_000, 20_000, 30_000, 30_000].entries()) {
    // Let the settled read schedule the next timer before advancing past it.
    await chat.clock.fastForward(delay - 1000)
    expect(checks).toBe(i + 1)
    const next = chat.waitForResponse(isConfig)
    await chat.clock.fastForward(2000)
    await (await next).finished()
    expect(checks).toBe(i + 2)
  }
  await expect(check).toBeEnabled()
  await question.press("Enter")
  await expect(question).toHaveValue("Keep this during the outage")
  expect(state.requests).toHaveLength(0)
})

for (const lifecycle of ["visibility", "page lifecycle"] as const) {
  test(`remote chat cancels checks on ${lifecycle} changes and ignores late unavailability`, async ({ page, context }) => {
    const state = await fixture(context, page, { execution: true, chat: false })
    await page.clock.install()
    await page.clock.pauseAt(new Date(Date.now() + 1000))
    const chat = await openChat(page)
    const question = chat.getByRole("textbox", { name: "Your question" })
    const ask = chat.getByRole("button", { name: "Ask", exact: true })
    await question.fill("Keep this through suspension")
    const suspend = (hidden: boolean) => chat.evaluate(({ lifecycle, hidden }) => {
      if (lifecycle === "visibility") {
        Object.defineProperty(document, "hidden", { value: hidden, configurable: true })
        document.dispatchEvent(new Event("visibilitychange"))
      } else {
        window.dispatchEvent(new PageTransitionEvent(hidden ? "pagehide" : "pageshow", { persisted: true }))
      }
    }, { lifecycle, hidden })

    let checks = 0
    let releaseLate!: () => Promise<void>
    await chat.route("**/api/config", route => {
      if (++checks === 1) {
        releaseLate = () => route.fulfill({ json: remoteConfig(false) }).catch(() => {})
        return
      }
      return route.fulfill({ json: remoteConfig(true) })
    })
    await suspend(true)
    await chat.clock.fastForward(60_000)
    expect(checks).toBe(0)

    await suspend(false)
    await chat.clock.fastForward(100)
    await expect.poll(() => checks).toBe(1)
    await chat.getByRole("button", { name: "Check availability", exact: true }).click()
    await expect(chat.getByRole("button", { name: "Checking…", exact: true })).toBeDisabled()
    const aborted = chat.waitForEvent("requestfailed", isConfig)
    await suspend(true)
    expect((await aborted).failure()?.errorText).toContain("ERR_ABORTED")
    await expect(chat.getByRole("status")).toHaveCount(0)
    await chat.clock.fastForward(60_000)
    expect(checks).toBe(1)
    await suspend(false)
    await chat.clock.fastForward(100)
    await expect(ask).toBeEnabled()
    await releaseLate()
    await chat.clock.fastForward(60_000)
    expect(checks).toBe(2)
    await expect(ask).toBeEnabled()
    await expect(question).toHaveValue("Keep this through suspension")
    expect(state.requests).toHaveLength(0)
  })
}

test("Shift+Tab accepts a visible ghost suggestion, with one undo step", async ({ page, context }) => {
  await fixture(context, page, { completion: true })
  const editor = page.getByRole("textbox", { name: `Edit ${name}` })
  await editor.fill("Build")
  await expect(page.locator(".completion-ghost")).toHaveText(" next")
  await editor.press("Shift+Tab")
  await expect(editor).toHaveValue("Build next")
  await expect(editor).toBeFocused()
  await editor.press("Control+z")
  await expect(editor).toHaveValue("Build")
})

test("plain Tab spaces rather than accepting a visible ghost", async ({ page, context }) => {
  await fixture(context, page, { completion: true })
  const editor = page.getByRole("textbox", { name: `Edit ${name}` })
  await editor.fill("Build")
  await expect(page.locator(".completion-ghost")).toHaveText(" next")
  await editor.press("Tab")
  await expect(editor).toHaveValue("Build ") // Column 5 to two-column stop 6.
  await expect(editor).toBeFocused()
})

test("preserve: plain Enter inserts a newline without automatic indentation", async ({ page, context }) => {
  const state = await fixture(context, page)
  const editor = page.getByRole("textbox", { name: `Edit ${name}` })
  await editor.press("Control+End")
  await editor.press("Enter")
  await expect(editor).toHaveValue("  Build a tool\n")
  expect(state.requests).toHaveLength(0)
  expect(state.unexpected).toEqual([])
})

test("preserve: Shift+Tab without a ghost leaves text unchanged and navigates backward", async ({ page, context }) => {
  await fixture(context, page)
  const editor = page.getByRole("textbox", { name: `Edit ${name}` })
  await editor.focus()
  await editor.press("Shift+Tab")
  await expect(editor).toHaveValue("  Build a tool")
  await expect(editor).not.toBeFocused()
})

test("preserve: chat Shift+Enter stays a newline and plain Enter sends", async ({ page, context }) => {
  const state = await fixture(context, page)
  const chat = await openChat(page)
  const question = chat.getByRole("textbox", { name: "Your question" })
  await question.fill("  First line")
  await question.press("Shift+Enter")
  await expect(question).toHaveValue("  First line\n")
  expect(state.requests).toHaveLength(0)
  await question.pressSequentially("Second line")
  await question.press("Enter")
  await expect(chat.locator(".assistant")).toContainText("Mock assistant answer")
  expect(state.requests[0]).toMatchObject({ name, messages: [{ role: "user", content: "First line\nSecond line" }] })
  expect(state.unexpected).toEqual([])
})

test("preserve: an unsaved file chats without creating a saved file or run", async ({ page, context }) => {
  const state = await fixture(context, page, { empty: true, execution: true })
  // Freeze opener autosave; popup still processes its own real timers/messages.
  await page.clock.install()
  await page.clock.pauseAt(new Date(Date.now() + 1000))
  await page.getByRole("textbox", { name: "New filename" }).fill(name)
  await page.getByRole("button", { name: "Create file" }).click()
  await page.getByRole("textbox", { name: `Edit ${name}` }).fill("Unsaved draft")
  const chat = await openChat(page)
  await chat.getByRole("textbox", { name: "Your question" }).fill("Explain my draft")
  await chat.getByRole("button", { name: "Ask", exact: true }).click()
  await expect(chat.locator(".assistant")).toContainText("Mock assistant answer")
  expect(state.requests[0]).toMatchObject({ name, spec: "Unsaved draft", unsaved: true, output: null })
  expect(state.fileWrites).toBe(0)
  expect(state.logs).toBe(0)
  expect(state.unexpected).toEqual([])
})

test("selected lines keep direction, undo and redo across tab switches", async ({ page, context }) => {
  await fixture(context, page)
  const editor = page.getByRole("textbox", { name: `Edit ${name}` })
  await editor.fill("one\ntwo\nthree")
  await editor.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(1, 8, "backward"))
  await editor.press("Tab")
  await expect(editor).toHaveValue("  one\n  two\nthree")
  expect(await editor.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd, node.selectionDirection])).toEqual([3, 12, "backward"])
  await page.getByRole("textbox", { name: "New filename" }).fill("other.md")
  await page.getByRole("button", { name: "Create file" }).click()
  const other = page.getByRole("textbox", { name: "Edit other.md" })
  await other.fill("Independent")
  await other.press("Tab")
  await page.getByRole("navigation", { name: "Editor tabs" }).getByRole("button", { name: new RegExp(`^${name}`) }).click()
  await editor.press("Control+z")
  await expect(editor).toHaveValue("one\ntwo\nthree")
  expect(await editor.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd, node.selectionDirection])).toEqual([1, 8, "backward"])
  await editor.press("Control+Shift+z")
  await expect(editor).toHaveValue("  one\n  two\nthree")
})

test("Escape releases forward focus once; IME and modified keys are untouched", async ({ page, context }) => {
  await fixture(context, page, { completion: true })
  const editor = page.getByRole("textbox", { name: `Edit ${name}` })
  await editor.fill("Build")
  await expect(page.locator(".completion-ghost")).toHaveText(" next")
  for (const init of [
    { key: "Tab", ctrlKey: true }, { key: "Tab", altKey: true }, { key: "Tab", metaKey: true },
    { key: "Enter", shiftKey: true, altKey: true }, { key: "Tab", isComposing: true },
    { key: "Enter", shiftKey: true, keyCode: 229 },
  ]) {
    await editor.dispatchEvent("keydown", init)
    await expect(editor).toHaveValue("Build")
  }
  await editor.dispatchEvent("compositionstart")
  await editor.dispatchEvent("keydown", { key: "Tab" })
  await editor.dispatchEvent("keydown", { key: "Enter", shiftKey: true })
  await expect(editor).toHaveValue("Build")
  await editor.dispatchEvent("compositionend")
  await editor.press("Escape")
  await editor.press("Tab")
  await expect(page.getByRole("button", { name: "Download", exact: true })).toBeFocused()
  await editor.focus()
  await editor.press("Tab")
  await expect(editor).toHaveValue("Build ")
  await expect(editor).toBeFocused()
  await editor.press("Control+z")
  await expect(editor).toHaveValue("Build")
})

for (const width of [1440, 320]) {
  test(`spacing preserves scrolled mirrors and caret at ${width}px`, async ({ page, context }) => {
    await fixture(context, page)
    await page.setViewportSize({ width, height: 900 })
    const editor = page.getByRole("textbox", { name: `Edit ${name}` })
    const value = "  Earlier line\n".repeat(60) + "  End"
    await editor.fill(value)
    await editor.press("Control+End")
    const top = await editor.evaluate((node: HTMLTextAreaElement) => node.scrollTop)
    await editor.press("Shift+Enter")
    await expect(editor).toHaveValue(value + "\n  ")
    expect(await editor.evaluate((node: HTMLTextAreaElement) => node.selectionStart)).toBe(value.length + 3)
    for (const layer of [".syntax-mirror", ".completion-mirror"]) {
      expect(await page.locator(layer).evaluate((node) => node.scrollTop)).toBe(await editor.evaluate((node) => node.scrollTop))
    }
    await editor.press("Control+z")
    await expect(editor).toHaveValue(value)
    expect(await editor.evaluate((node: HTMLTextAreaElement) => node.scrollTop)).toBe(top)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })
}

test("chat launches beside the Performance placeholder, reuses its popup and focuses the composer without side effects", async ({ page, context }) => {
  await blockPerformancePopup(page)
  const state = await fixture(context, page, { execution: true })
  await page.getByRole("button", { name: "Performance", exact: true }).click()
  const chat = await openChat(page)
  await expect(chat.getByRole("textbox", { name: "Your question" })).toBeFocused()
  await expect(chat.getByRole("heading", { name, exact: true })).toBeVisible()
  await chat.getByRole("link", { name: "Open workspace" }).focus()
  await page.getByRole("button", { name: "Open session chat", exact: true }).click()
  await expect(chat.getByRole("textbox", { name: "Your question" })).toBeFocused()
  expect(context.pages()).toHaveLength(2)
  expect(state.logs).toBe(0)
  expect(state.requests).toHaveLength(0)
  expect(state.fileWrites).toBe(0)
  expect(state.unexpected).toEqual([])
})

test("detached Performance and session chat refocus independently without retargeting or mutations", async ({ page, context }) => {
  const writes: string[] = []
  context.on("request", request => {
    const path = new URL(request.url()).pathname
    if (path.startsWith("/api/") && !["GET", "HEAD"].includes(request.method())) writes.push(`${request.method()} ${path}`)
  })
  const state = await fixture(context, page, { execution: true, twoSpecs: true })
  const performanceButton = page.getByRole("button", { name: "Performance", exact: true })
  const chatButton = page.getByRole("button", { name: "Open session chat", exact: true })
  const opened = page.waitForEvent("popup")
  await performanceButton.click()
  const performance = await opened
  const review = performance.getByRole("dialog", { name: "Recursive performance" })
  await expect(review.getByRole("button", { name: "Cancel recursive batch" })).toBeVisible()
  await review.getByLabel("Batch target").selectOption("spec")
  const captured = review.getByText(`Captured spec: ${name} · revision ${revision.slice(0, 12)}.`)
  await expect(captured).toBeVisible()
  const chat = await openChat(page)
  const question = chat.getByRole("textbox", { name: "Your question" })
  await expect(chat.getByRole("heading", { name, exact: true })).toBeVisible()

  // Chromium's headless window activation isn't observable as OS focus.
  // Observe the real focus calls on each child and the chat's composer focus.
  const trackFocus = (child: Page) => child.evaluateHandle(() => {
    const original = window.focus.bind(window)
    const observed = { calls: 0 }
    window.focus = () => { observed.calls++; original() }
    return observed
  })
  const performanceFocus = await trackFocus(performance)
  const chatFocus = await trackFocus(chat)
  await page.getByRole("tabpanel").getByRole("button", { name: otherName, exact: false }).click()
  await expect(page.getByRole("textbox", { name: `Edit ${otherName}` })).toHaveValue("Second saved spec")
  await performanceButton.click()
  expect(await performanceFocus.jsonValue()).toEqual({ calls: 1 })
  expect(await chatFocus.jsonValue()).toEqual({ calls: 0 })
  await expect(captured).toBeVisible()

  await page.getByRole("navigation", { name: "Editor tabs" }).getByRole("button", { name, exact: true }).click()
  await chat.getByRole("link", { name: "Open workspace" }).focus()
  await chatButton.click()
  await expect(question).toBeFocused()
  // Chat may also focus itself when handling the opener's focus message.
  expect((await chatFocus.jsonValue()).calls).toBeGreaterThan(0)
  expect(await performanceFocus.jsonValue()).toEqual({ calls: 1 })
  expect(context.pages()).toEqual([page, performance, chat])

  await chat.close()
  await expect(captured).toBeVisible()
  const replacementChat = await openChat(page)
  const closed = performance.waitForEvent("close")
  await performance.getByRole("button", { name: "Close Performance" }).click()
  await closed
  await expect(replacementChat.getByRole("heading", { name, exact: true })).toBeVisible()
  expect(context.pages()).toEqual([page, replacementChat])
  expect(state.logs).toBe(0)
  expect(state.unexpected).toEqual([])
  expect(writes).toEqual([])
})

test("outage and recovery segment history without changing last-answer evidence", async ({ page, context }) => {
  const state = await fixture(context, page, { execution: true })
  const run = { id: "known-run", name, status: "running", output: "RUN EVIDENCE", truncated: false, recoverable: true }
  let unavailable = false
  let id = run.id
  await context.route(`**/api/files/${name}/run`, (route) => route.fulfill({ json: { ...run, id } }))
  await context.route(`**/api/files/${name}/run/log`, (route) => route.fulfill({ json: { ...run, id, transportUnavailable: unavailable } }))
  const chat = await openChat(page)
  const question = chat.getByRole("textbox", { name: "Your question" })
  const send = async (text: string) => { await question.fill(text); await question.press("Enter"); await expect(question).toHaveValue("") }
  await send("Explain run evidence")
  expect(state.requests[0].output).toMatchObject({ id: "known-run", output: "RUN EVIDENCE" })
  unavailable = true
  await send("Explain just the file")
  expect(state.requests[1]).toMatchObject({ output: null, messages: [{ role: "user", content: "Explain just the file" }] })
  await expect(chat.getByRole("status")).toContainText("outage does not mean the run ended")
  await expect(chat.getByText(/Last answer: Session output unavailable/)).toBeVisible()
  await chat.getByText("Inspect last answer input", { exact: true }).click()
  await expect(chat.locator(".chat-answer-context")).toContainText("Output unavailable / file only")
  await expect(chat.getByRole("region", { name: "Chat context" })).toContainText("known-run")
  await expect(chat.locator(".chat-answer-context pre").last()).toHaveText("No output supplied.")
  await send("More about this file")
  expect(state.requests[2].messages).toEqual([
    { role: "user", content: "Explain just the file" }, { role: "assistant", content: "Mock assistant answer" }, { role: "user", content: "More about this file" },
  ])
  unavailable = false
  await send("Run recovered")
  expect(state.requests[3].messages).toEqual([{ role: "user", content: "Run recovered" }])
  id = "new-run"
  await send("New run")
  expect(state.requests[4]).toMatchObject({ output: { id }, messages: [{ role: "user", content: "New run" }] })
})

for (const mode of ["timeout", "unavailable-status"] as const) {
  test(`optional output ${mode} sends only file context and ignores late results`, async ({ page, context }) => {
    const state = await fixture(context, page, { execution: true })
    let release!: () => Promise<void>
    await context.route(`**/api/files/${name}/run/log`, async (route) => {
      const json = { id: "stale-run", name, status: mode === "timeout" ? "running" : "unavailable: SSH", output: "STALE OUTPUT", truncated: false, recoverable: true }
      if (mode === "timeout") release = async () => { await route.fulfill({ json }).catch(() => {}) }
      else await route.fulfill({ json })
    })
    const chat = await openChat(page)
    const question = chat.getByRole("textbox", { name: "Your question" })
    await question.fill("Explain file only")
    await question.press("Enter")
    await expect(question).toHaveValue("", { timeout: 7000 })
    expect(state.requests[0]).toMatchObject({ name, spec: state.content, output: null })
    if (mode === "timeout") await release()
    await chat.getByText("Inspect last answer input", { exact: true }).click()
    await expect(chat.locator(".chat-answer-context pre").last()).toHaveText("No output supplied.")
    await expect(chat.getByText(/Last answer: Session output unavailable/)).toBeVisible()
  })
}

for (const status of [401, 403]) {
  test(`HTTP ${status} blocks a provider call and retains the draft`, async ({ page, context }) => {
    const state = await fixture(context, page, { execution: true })
    await context.route(`**/api/files/${name}/run/log`, (route) => route.fulfill({ status, json: { error: "Authentication required" } }))
    const chat = await openChat(page)
    const question = chat.getByRole("textbox", { name: "Your question" })
    await question.fill("Keep this draft")
    await question.press("Enter")
    await expect(chat.getByRole("alert")).toHaveText("Authentication required")
    await expect(question).toHaveValue("Keep this draft")
    expect(state.requests).toHaveLength(0)
  })
}

test("closed opener uses the named saved file; unreadable file is not fabricated", async ({ page, context }) => {
  const state = await fixture(context, page)
  const chat = await openChat(page)
  await page.close()
  let missing = true
  await context.route(`**/api/files/${name}`, (route) => missing
    ? route.fulfill({ status: 404, json: { error: "File missing" } })
    : route.fulfill({ json: { name, content: "", revision: "blank" } }))
  const question = chat.getByRole("textbox", { name: "Your question" })
  await question.fill("Keep me for retry")
  await question.press("Enter")
  await expect(chat.getByRole("alert")).toContainText("File context unavailable. Reopen this file")
  await expect(question).toHaveValue("Keep me for retry")
  expect(state.requests).toHaveLength(0)
  missing = false
  await question.press("Enter")
  await expect(question).toHaveValue("")
  expect(state.requests[0]).toMatchObject({ name, spec: "", unsaved: false, output: null })
})

test("duplicate submits are blocked; provider errors preserve history for retry", async ({ page, context }) => {
  const state = await fixture(context, page)
  const chat = await openChat(page)
  const question = chat.getByRole("textbox", { name: "Your question" })
  await question.fill("First")
  await question.press("Enter")
  await expect(question).toHaveValue("")
  let count = 0
  let release!: () => Promise<void>
  await context.route("**/api/chat", (route) => {
    count++
    state.requests.push(route.request().postDataJSON())
    release = async () => { await route.fulfill({ status: 503, json: { error: "Provider unavailable" } }) }
  })
  await question.fill("Retry me")
  await question.evaluate((node: HTMLTextAreaElement) => { node.form!.requestSubmit(); node.form!.requestSubmit() })
  await expect.poll(() => count).toBe(1)
  await release()
  await expect(chat.getByRole("alert")).toHaveText("Provider unavailable")
  await expect(question).toHaveValue("Retry me")
  await expect(chat.getByRole("log").locator("article")).toHaveCount(2)
  await context.unroute("**/api/chat")
  await question.press("Enter")
  await expect(question).toHaveValue("")
  expect(state.requests[1].messages).toEqual(state.requests[2].messages)
  await expect(chat.getByRole("log").locator("article")).toHaveCount(4)
})
