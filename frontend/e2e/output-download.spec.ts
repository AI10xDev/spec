import { expect, test } from "@playwright/test"
import { readFile } from "node:fs/promises"
import { createServer } from "vite"
import type { ViteDevServer } from "vite"

let server: ViteDevServer
let url: string
const files = ["first.md", "second.md", "empty.md"]
const logs = { "first.md": "First run log", "second.md": "Second run log: 世界\n    indented\n\n```", "empty.md": "" }

test.beforeAll(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0, hmr: false } })
  await server.listen()
  url = server.resolvedUrls!.local[0]
})

test.afterAll(async () => { await server?.close() })

test("downloads the selected run as Markdown and PDF in the workspace and detached output", async ({ context, page }) => {
  const writes: string[] = []
  await context.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname
    if (route.request().method() !== "GET") {
      writes.push(path)
      return route.abort()
    }
    if (path === "/api/config") return route.fulfill({ json: { execution: true } })
    if (path === "/api/repository") return route.fulfill({ json: { connected: false, dirty: false, directory: null, model: "" } })
    if (path === "/api/queued-builds") return route.fulfill({ json: [] })
    if (path === "/api/runs") return route.fulfill({ json: { runs: [], truncated: false } })
    if (path === "/api/files") return route.fulfill({ json: files.map(name => ({ name, bytes: 20, modified: 1 })) })
    for (const name of files as (keyof typeof logs)[]) {
      if (path === `/api/files/${name}`) return route.fulfill({ json: { name, content: `Editor text for ${name}`, revision: "1" } })
      if (path === `/api/files/${name}/run` || path === `/api/files/${name}/run/log`) {
        return route.fulfill({ json: { id: `run-${name.split(".")[0]}`, name, output: logs[name], status: "completed", truncated: false, recoverable: false, continuable: false } })
      }
    }
    return route.fulfill({ status: 404, json: { error: "Not mocked" } })
  })
  await page.goto(`${url}#token=synthetic-test-token`)
  const select = (name: string) => page.getByRole("tabpanel").getByRole("button", { name: name, exact: false }).click()
  const markdown = page.getByRole("button", { name: "Download output Markdown" })
  const pdf = page.getByRole("button", { name: "Download output PDF" })

  await select("empty.md")
  await expect(markdown).toBeDisabled()
  await expect(pdf).toBeDisabled()
  await select("first.md")
  await expect(page.getByLabel("Run output")).toHaveText(logs["first.md"])
  await select("second.md")
  await expect(page.getByLabel("Run output")).toContainText("Second run log: 世界")

  await page.setViewportSize({ width: 320, height: 800 })
  for (const button of [pdf, markdown]) {
    await expect(button).toBeVisible()
    const bounds = (await button.boundingBox())!
    expect(bounds.x).toBeGreaterThanOrEqual(0)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(320)
  }
  const [inline] = await Promise.all([page.waitForEvent("download"), markdown.click()])
  expect(inline.suggestedFilename()).toBe("second.md-run-second-output.md")
  const text = await readFile(await inline.path(), "utf8")
  expect(text).toContain("- **Run:** run-second")
  expect(text).toContain(logs["second.md"])
  expect(text).not.toMatch(/First run log|Editor text/)

  const [inlinePdf] = await Promise.all([page.waitForEvent("download"), pdf.click()])
  expect(inlinePdf.suggestedFilename()).toBe("second.md-run-second-output.pdf")
  expect((await readFile(await inlinePdf.path())).subarray(0, 5).toString()).toBe("%PDF-")

  const [popup] = await Promise.all([page.waitForEvent("popup"), page.getByRole("button", { name: "Maximize output" }).click()])
  await expect(popup.getByRole("button", { name: "Restore output", exact: true })).toBeVisible()
  const [detachedMarkdown] = await Promise.all([popup.waitForEvent("download"), popup.getByRole("button", { name: "Download output Markdown" }).click()])
  expect(detachedMarkdown.suggestedFilename()).toBe(inline.suggestedFilename())
  expect(await readFile(await detachedMarkdown.path(), "utf8")).toContain(logs["second.md"])
  const [detachedPdf] = await Promise.all([popup.waitForEvent("download"), popup.getByRole("button", { name: "Download output PDF" }).click()])
  expect(detachedPdf.suggestedFilename()).toBe(inlinePdf.suggestedFilename())
  expect((await readFile(await detachedPdf.path())).subarray(0, 5).toString()).toBe("%PDF-")
  expect(writes).toEqual([])
})
