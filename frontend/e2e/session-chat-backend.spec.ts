import "./retirement-guard"
import { expect, test } from "@playwright/test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"

test("remote session chat answers from the selected file and retains the draft on provider failure", async ({ page, context }) => {
  const root = await mkdtemp(path.resolve(".session-chat-e2e-"))
  const workspace = path.join(root, "workspace")
  const execution = path.join(root, "execution")
  const filename = "selected.md"
  const spec = "Explain this selected file.\n"
  const answer = "A deterministic Azure fixture answer."
  const unavailable = path.join(root, "provider-unavailable")
  const callsFile = path.join(root, "provider-calls.jsonl")
  try {
    await mkdir(workspace, { mode: 0o700 })
    await mkdir(path.join(execution, ".git"), { recursive: true })
    const filenamePath = path.join(workspace, filename)
    await writeFile(filenamePath, spec)
    await writeFile(path.join(workspace, "other.md"), "Not the selected file.\n")
    await writeFile(callsFile, "")
    await writeFile(path.join(execution, "opencode.json"), JSON.stringify({
      providers: { azure: {
        request: { body: { resourceName: "fixture-resource", apiKey: "synthetic-fixture-key" } },
        models: { "gpt-6.3-astra": { api: { id: "fixture-deployment" } } },
      } },
    }))
    const ssh = path.join(root, "ssh-fixture")
    await copyFile(path.resolve("e2e/fixtures/session-chat-ssh.py"), ssh)
    await chmod(ssh, 0o700)
    const backend = spawn(path.resolve("../backend/target/debug/spec"), [], {
      cwd: root,
      env: {
        PATH: "/usr/bin:/bin", HOME: root, SPEC_WORKSPACE: workspace,
        SPEC_UI_DIR: path.resolve("dist"), SPEC_PORT: "0", SPEC_AI_ENV_FILE: "/dev/null",
        SPEC_SSH_TARGET: "fixture.invalid", SPEC_SSH_WORKSPACE: execution, SPEC_SSH_BINARY: ssh,
      },
      stdio: ["ignore", "pipe", "ignore"],
    })
    try {
      const url = await new Promise<string>((resolve, reject) => {
        let output = ""
        const timer = setTimeout(() => reject(new Error("Fixture backend did not start")), 10000)
        backend.stdout.on("data", chunk => {
          output += chunk.toString()
          const match = output.match(/Spec: (http:\/\/127\.0\.0\.1:\d+\/#token=[a-f0-9]+)/)
          if (match) { clearTimeout(timer); resolve(match[1]) }
        })
        backend.once("error", error => { clearTimeout(timer); reject(error) })
        backend.once("exit", code => { clearTimeout(timer); reject(new Error(`Fixture backend exited (${code})`)) })
      })
      const writes: string[] = []
      context.on("request", request => {
        const pathname = new URL(request.url()).pathname
        const method = request.method()
        if (pathname.startsWith("/api/") && !["GET", "HEAD"].includes(method) && pathname !== "/api/chat") {
          writes.push(`${method} ${pathname}`)
        }
      })
      await page.goto(url)
      await page.getByRole("tabpanel").getByRole("button", { name: filename, exact: false }).click()
      const popup = page.waitForEvent("popup")
      const config = context.waitForEvent("response", response =>
        new URL(response.url()).pathname === "/api/config" && response.request().frame().page() !== page)
      await page.getByRole("button", { name: "Open session chat", exact: true }).click()
      const chat = await popup
      expect(await (await config).json()).toMatchObject({ execution: true, chat: true, completion: false })
      await expect(chat.getByRole("heading", { name: filename, exact: true })).toBeVisible()
      const question = chat.getByRole("textbox", { name: "Your question" })
      await expect(question).toBeEnabled()
      expect(await readFile(callsFile, "utf8")).toBe("") // Probing does not call the provider.

      async function ask(text: string, status: number) {
        const response = chat.waitForResponse(r => new URL(r.url()).pathname === "/api/chat")
        await question.fill(text)
        await question.press("Enter")
        expect((await response).status()).toBe(status)
      }

      await ask("What does this file specify?", 200)
      await expect(chat.locator(".assistant").getByText(answer, { exact: true })).toBeVisible()
      await expect(question).toHaveValue("")

      await writeFile(unavailable, "")
      await ask("Keep this follow-up", 503)
      await expect(chat.getByRole("alert")).toContainText("Remote chat is unavailable")
      await expect(question).toHaveValue("Keep this follow-up")
      await expect(chat.locator(".assistant")).toHaveCount(1)

      await rm(unavailable)
      const retry = chat.waitForResponse(r => new URL(r.url()).pathname === "/api/chat")
      await question.press("Enter")
      expect((await retry).status()).toBe(200)
      await expect(chat.locator(".assistant")).toHaveCount(2)
      await expect(question).toHaveValue("")

      const calls = (await readFile(callsFile, "utf8")).trim().split("\n").map(line => JSON.parse(line))
      expect(calls).toHaveLength(3)
      for (const call of calls) {
        expect(call).toMatchObject({ model: "fixture-deployment", tools: [], store: false })
        expect(JSON.parse(call.input[0].content)).toMatchObject({ name: filename, spec, output: null, unsaved: false })
      }
      expect(calls[1].input.at(-1)).toEqual({ role: "user", content: "Keep this follow-up" })
      expect(calls[2].input).toEqual(calls[1].input)
      expect(writes).toEqual([])
      expect(await readFile(filenamePath, "utf8")).toBe(spec)
    } finally {
      if (backend.pid && backend.exitCode === null && backend.signalCode === null) {
        const exited = once(backend, "exit")
        const timer = setTimeout(() => backend.kill("SIGKILL"), 5000)
        backend.kill("SIGTERM")
        try { await exited } finally { clearTimeout(timer) }
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
