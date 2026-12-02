import { test, expect } from "@playwright/test"
import { spawn, type ChildProcess } from "node:child_process"
import path from "node:path"

let fixture: ChildProcess
let url: string
let stderr = ""
test.beforeAll(async () => {
  fixture = spawn(path.resolve("../.venv/bin/python"), ["-B", path.resolve("../scripts/wss-browser-fixture.py")], { stdio: ["pipe", "pipe", "pipe"] })
  fixture.stderr!.on("data", (data) => { stderr += data.toString() })
  url = await new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("WSS fixture did not start: " + stderr)), 15000)
    fixture.stdout!.once("data", (data) => { clearTimeout(timeout); resolve(data.toString().trim()) })
    fixture.once("exit", () => { clearTimeout(timeout); reject(new Error(stderr)) })
  })
})
test.afterAll(async () => {
  if (fixture?.exitCode === null) {
    const exited = new Promise<number | null>((resolve) => fixture.once("exit", resolve))
    fixture.stdin!.end("stop\n")
    expect(await exited, stderr).toBe(0)
  }
})

test("real TLS VM bridge → backend socket → browser, feedback and explicit approval", async ({ page }) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("dialog", (dialog) => void dialog.accept())
  await page.goto(url)
  await page.getByRole("textbox", { name: "New filename" }).fill("wss-browser.md")
  await page.getByRole("button", { name: "Create file" }).click()
  await page.getByRole("textbox", { name: "Edit wss-browser.md", exact: true }).fill("Build via WSS")
  await page.getByRole("button", { name: "Save & run" }).click()
  await expect(page.getByLabel("Run output")).toContainText("streaming stdout €")
  await expect(page.getByLabel("Run output")).toContainText("streaming stderr")
  await expect(page.getByRole("button", { name: "Approve & implement" })).toBeEnabled()
  await expect(page.locator(".output-window-actions .badge")).toContainText("WSS / Builder")
  await page.getByLabel("Feedback to build session").fill("Revise the plan, not approval")
  await page.getByRole("button", { name: "Send & revise builder" }).click()
  await expect(page.getByRole("button", { name: "Approve & implement" })).toBeEnabled()
  await page.getByRole("button", { name: "Approve & implement" }).click()
  await expect(page.locator(".output-window-actions .badge")).toContainText("WSS / Integrator")
  await expect(page.getByRole("button", { name: "Approve & implement" })).toHaveCount(0)
  await expect(page.getByText("Validated fixture report", { exact: true })).toBeVisible()
  expect(errors).toEqual([])
})

test("selector is independent, preserves drafts, supports keyboard and narrow layout", async ({ page }) => {
  await page.goto(url)
  await page.getByRole("textbox", { name: "New filename" }).fill("draft.md")
  await page.getByRole("button", { name: "Create file" }).click()
  const editor = page.getByRole("textbox", { name: "Edit draft.md", exact: true })
  await editor.fill("Draft preserved while configuring execution")
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  await expect(page.getByRole("heading", { name: "Execution connection" })).toBeVisible()
  const selector = page.getByLabel("Connection", { exact: true })
  await expect(selector).toHaveValue("wss")
  await selector.focus()
  await selector.selectOption("ssh")
  await selector.selectOption("wss")
  await page.getByRole("button", { name: "Save connection" }).click()
  await expect(page.getByText("Execution preference saved. Existing runs keep their original connection.")).toBeVisible()
  await page.setViewportSize({ width: 320, height: 800 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
  await page.getByRole("button", { name: "Back to workspace" }).click()
  await expect(editor).toHaveValue("Draft preserved while configuring execution")
})
