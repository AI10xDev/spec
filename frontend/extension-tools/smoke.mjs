import { chromium, expect } from "@playwright/test"
import { execFileSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { DEMO_TOKEN, startMockGateway } from "../fixtures/mock-gateway.mjs"

const extension = fileURLToPath(new URL("../dist-extension", import.meta.url))
const profile = await mkdtemp(fileURLToPath(new URL("../.extension-smoke-", import.meta.url)))
let context
let gateway

try {
  const { key, cert, pin } = JSON.parse(execFileSync(
    "python3", [fileURLToPath(new URL("./test-tls.py", import.meta.url))], { encoding: "utf8" },
  ))
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    timeout: 15_000,
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      `--ignore-certificate-errors-spki-list=${pin}`,
    ],
  })
  context.setDefaultTimeout(7_000)
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker", { timeout: 10_000 })
  expect(worker.url()).toMatch(/^chrome-extension:\/\/[a-p]{32}\/background\.js$/)
  const origin = `chrome-extension://${new URL(worker.url()).hostname}`
  const workspace = `${origin}/index.html`
  gateway = startMockGateway({ tls: { key, cert }, origin })
  const address = `wss://127.0.0.1:${gateway.server.port}/spec`
  const unexpected = []
  const errors = []
  const sockets = []
  let accepted = 0
  let writes = 0

  // Block off-origin HTTP traffic from workspace pages and record all socket URLs.
  await context.route("**/*", (route) => {
    const url = route.request().url()
    if (url.startsWith(`${origin}/`)) return route.continue()
    unexpected.push(url)
    return route.abort()
  })
  context.on("page", (page) => {
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("console", (message) => {
      if (/Content Security Policy/i.test(message.text())) errors.push(message.text())
    })
    page.on("websocket", (socket) => {
      sockets.push(socket)
      if (socket.url() !== address) unexpected.push(socket.url())
      socket.on("framereceived", ({ payload }) => { if (JSON.parse(payload).type === "ready") accepted++ })
      socket.on("framesent", ({ payload }) => {
        const frame = JSON.parse(payload)
        if (frame.type === "request" && frame.method !== "GET") writes++
      })
    })
  })

  // Playwright does not expose toolbar UI. Call the registered action's handler
  // in the real MV3 worker, exercising Chrome's actual tab and window APIs.
  const activate = () => worker.evaluate(async () => {
    if (!chrome.action.onClicked.hasListeners()) throw new Error("Toolbar action has no listener")
    await activateWorkspace()
  })
  const [page] = await Promise.all([context.waitForEvent("page"), activate()])
  await page.waitForURL(workspace)
  await expect(page.getByRole("heading", { name: "Spec for Chrome" })).toBeVisible()
  const other = await context.newPage()
  await other.bringToFront()
  await activate()
  expect(context.pages().filter((tab) => tab.url() === workspace)).toEqual([page])
  await expect.poll(() => worker.evaluate(async (url) => {
    const [context] = await chrome.runtime.getContexts({ contextTypes: ["TAB"], documentUrls: [url] })
    return (await chrome.tabs.get(context.tabId)).active
  }, workspace)).toBe(true)
  await other.close()

  const section = page.getByRole("region", { name: "WebSocket Gateway" })
  const status = section.getByRole("status")
  const input = section.getByRole("textbox", { name: "Gateway address" })
  const saveAddress = section.getByRole("button", { name: "Save gateway address" })
  const token = section.getByLabel("Gateway access token")
  const connect = section.getByRole("button", { name: "Test connection" })
  await expect(status).toHaveText("Not configured")
  for (const invalid of ["ws://127.0.0.1/spec", "wss://user:pass@example.invalid/spec", `${address}?key=value`, `${address}#fragment`]) {
    await input.fill(invalid)
    await saveAddress.click()
    await expect(section.getByRole("alert")).toBeVisible()
    await expect(status).toHaveText("Not configured")
  }
  expect(sockets).toHaveLength(0)
  await input.fill(address)
  await saveAddress.click()
  await page.reload()
  await expect(input).toHaveValue(address)
  const enter = async (value) => { await token.fill(value); await connect.click() }
  await enter("wrong-synthetic-token")
  await expect(status).toHaveText("Gateway authentication rejected.")
  await expect(token).toHaveValue("")
  await enter(DEMO_TOKEN)
  await expect(status).toHaveText("Connected")
  await section.getByRole("button", { name: "Open workspace" }).click()
  await page.getByRole("tabpanel").getByRole("button", { name: /demo\.md/ }).click()
  const editor = page.getByRole("textbox", { name: "Edit demo.md" })
  await expect(editor).toHaveValue("# Synthetic gateway workspace\n")
  const saved = "# Saved through the synthetic gateway\n"
  await editor.fill(saved)
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByRole("status").filter({ hasText: "Saved demo.md" })).toBeVisible()
  expect(writes).toBe(1)

  const settings = page.getByRole("button", { name: "Settings", exact: true })
  const draft = "# Save with a lost acknowledgement"
  gateway.interruptNextSave()
  await editor.fill(draft)
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByRole("alert").filter({ hasText: "its outcome is unknown" })).toBeVisible()
  await expect(page.getByText(/Gateway · .*Reconnecting/)).toBeVisible()
  await expect(page.getByText("Gateway · Connected", { exact: true })).toBeVisible()
  expect(accepted).toBe(2)
  expect(writes).toBe(2)
  await expect(editor).toHaveValue(draft)

  await settings.click()
  await input.fill(`${address}/other`)
  let sawConfirmation = false
  page.once("dialog", async (dialog) => { sawConfirmation = dialog.type() === "confirm"; await dialog.dismiss() })
  await saveAddress.click()
  await expect(section.getByRole("alert")).toHaveText("Gateway address was not changed.")
  expect(sawConfirmation).toBe(true)
  expect(await page.evaluate(() => localStorage.getItem("spec-gateway-address"))).toBe(address)

  await page.getByRole("button", { name: "Back to workspace" }).click()
  await expect(editor).toHaveValue(draft)
  await settings.click()
  page.once("dialog", (dialog) => dialog.accept())
  await section.getByRole("button", { name: "Disconnect" }).click()
  await expect(page.getByRole("heading", { name: "Spec for Chrome" })).toBeVisible()
  await expect(token).toHaveValue("")
  await expect.poll(() => sockets.every((socket) => socket.isClosed())).toBe(true)
  expect(await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } })))
    .toEqual({ local: { "spec-gateway-address": address }, session: {} })
  await page.reload()
  await expect(input).toHaveValue(address)
  await expect(connect).toBeDisabled()
  await input.fill(`${address}/other`)
  await saveAddress.click()
  await page.reload()
  await expect(input).toHaveValue(`${address}/other`)
  await expect(connect).toBeDisabled()
  expect(sockets).toHaveLength(3) // Rejected, authenticated, recovered; no reload or alternate address dial.
  expect(writes).toBe(2)
  await section.getByRole("button", { name: "Clear address" }).click()
  await expect(status).toHaveText("Not configured")
  expect(await page.evaluate(() => localStorage.getItem("spec-gateway-address"))).toBeNull()
  expect(unexpected).toEqual([])
  expect(errors).toEqual([])
  console.log("Extension smoke passed (isolated Chromium and synthetic loopback gateway).")
} finally {
  try { await context?.close() } finally {
    gateway?.server.stop(true)
    await rm(profile, { recursive: true, force: true })
  }
}
