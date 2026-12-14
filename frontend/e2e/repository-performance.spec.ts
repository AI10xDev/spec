import "./retirement-guard"
import { test, expect, type Page } from "@playwright/test"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { access, copyFile, chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { MaintenanceView } from "../src/performance-placeholder"

// Real UI, authenticated Rust backend, detached launcher and Git plumbing.
// SSH and model stages are deterministic fixtures; GitHub HTTPS is mapped to a
// local repository except for the opt-in read-only public-source smoke test.
let child: ChildProcess | undefined
let home: string
let upstream: string
let url: string
const repoURL = "https://github.com/ai10xdev/spec"
const sshTarget = "fixture.invalid"
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")
const git = (...args: string[]) => execFileSync("git", args, { cwd: upstream, encoding: "utf8" }).trim()

async function start(mode: "passing" | "abort" | "live" | "stalled" | "review", unresolved: { foreign?: number; current?: number; aliasOfPinnedSource?: boolean } = {}) {
  home = await mkdtemp(path.join(tmpdir(), "spec-repository-performance-"))
  upstream = path.join(home, "upstream")
  const workspace = path.join(home, "editor")
  const execution = path.join(home, "execution")
  const bin = path.join(home, "bin")
  for (const item of [upstream, workspace, execution, bin]) await mkdir(item, { mode: 0o700 })
  git("init", "-q")
  await writeFile(path.join(upstream, "counter.txt"), "0\n")
  git("add", "counter.txt")
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Reviewed initial commit")
  const ssh = path.join(bin, "ssh-fixture")
  await writeFile(ssh, '#!/bin/bash\nexec /bin/bash -c "${!#}"\n', { mode: 0o700 })
  const base = git("rev-parse", "HEAD")
  const pinned = path.join(execution, ".spec-isolated", "github", sha256(`${repoURL}@${base}`))
  const prior: { id: string; file: string; contents: string }[] = []
  const storage = path.join(workspace, ".spec-output")
  const seed = async (count: number, identity: string) => {
    if (!count) return
    await mkdir(storage, { mode: 0o700, recursive: true })
    for (let n = 0; n < count; n++) {
      const id = randomUUID()
      const file = path.join(storage, `${id}.json`)
      // A same-label ordinary run must not share the isolated batch's guard.
      const name = prior.length === 0 ? `performance-github-${sha256(repoURL)}` : `older-${prior.length}.md`
      const contents = JSON.stringify({ id, name, status: "unavailable", output: [], truncated: false, remote_identity: identity, recover: true })
      await writeFile(file, contents, { mode: 0o600 })
      prior.push({ id, file, contents })
    }
  }
  await seed(unresolved.foreign ?? 0, sha256(JSON.stringify([ssh, "old-config.invalid", unresolved.aliasOfPinnedSource ? pinned : execution, null])))
  await seed(unresolved.current ?? 0, sha256(JSON.stringify([ssh, sshTarget, execution, null])))
  let remoteRecord: { file: string; contents: string } | undefined
  if (unresolved.aliasOfPinnedSource) {
    await mkdir(pinned, { recursive: true, mode: 0o700 })
    execFileSync("git", ["-C", pinned, "init", "-q"])
    await chmod(path.join(pinned, ".git"), 0o700)
    execFileSync("git", ["-C", pinned, "fetch", "-q", upstream, base])
    execFileSync("git", ["-C", pinned, "update-ref", "--no-deref", "HEAD", base])
    // A different SSH fingerprint can still point to the same physical source.
    // The execution host sees an unresolved on-disk registry entry, not a clean lease.
    const { id } = prior[0]
    const run = path.join(pinned, ".spec-runs", `run-${id}`)
    const registry = path.join(pinned, ".git", "spec-harness")
    await mkdir(run, { recursive: true, mode: 0o700 })
    await mkdir(registry, { mode: 0o700 })
    remoteRecord = { file: path.join(registry, `run-${id}`), contents: `${run}\0build\0` }
    await writeFile(remoteRecord.file, remoteRecord.contents, { mode: 0o600 })
  }
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim()
  if (mode !== "live") await writeFile(path.join(bin, "git"), `#!/bin/bash
set -eu
args=()
for arg; do
  case "$arg" in
    '${repoURL}.git')
      printf '%s\\n' "$arg" >> "$HOME/github-reads"
      if [[ -e "$HOME/hold-fetch" && " $* " == *" fetch "* ]]; then
        touch "$HOME/fetch-entered"
        while [[ -e "$HOME/hold-fetch" && $SECONDS -lt 35 ]]; do sleep 0.03; done
        [[ ! -e "$HOME/hold-fetch" ]] || exit 98
      fi
      args+=("file://$HOME/upstream"); export GIT_ALLOW_PROTOCOL=file ;;
    *://*) exit 99 ;;
    *) args+=("$arg") ;;
  esac
done
exec ${JSON.stringify(realGit)} "\${args[@]}"
`, { mode: 0o700 })
  const runner = path.join(bin, "fixture-runner")
  await copyFile(path.resolve("e2e/fixtures/repository-performance-runner.py"), runner)
  await chmod(runner, 0o700)
  await writeFile(path.join(home, ".bash_aliases"), 'export SPEC_WORKFLOW_RUNNER="$HOME/bin/fixture-runner"\n', { mode: 0o600 })
  const server = spawn(path.resolve("../backend/target/debug/spec"), [], {
    cwd: home,
    env: {
      HOME: home, PATH: `${bin}:${process.env.PATH}`, SPEC_TEST_REPOSITORY_MODE: mode,
      SPEC_WORKSPACE: workspace, SPEC_UI_DIR: process.env.SPEC_E2E_UI_DIR ?? path.resolve("dist"), SPEC_PORT: "0",
      SPEC_AI_ENV_FILE: "/dev/null", SPEC_SSH_BINARY: ssh, SPEC_SSH_TARGET: sshTarget,
      SPEC_SSH_WORKSPACE: execution,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  child = server
  server.stderr!.resume()
  url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Fixture backend did not start")), 15000)
    let text = ""
    server.stdout!.on("data", chunk => {
      text += chunk.toString()
      const match = text.match(/Spec: (http:\/\/127\.0\.0\.1:\d+\/#token=[a-f0-9]+)/)
      if (match) { clearTimeout(timer); resolve(match[1]) }
    })
    server.once("error", e => { clearTimeout(timer); reject(e) })
    server.once("exit", () => { clearTimeout(timer); reject(new Error("Fixture backend exited")) })
  })
  return { execution, base, pinned, prior, remoteRecord }
}

test.afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const server = child
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => server.kill("SIGKILL"), 5000)
      server.once("exit", () => { clearTimeout(timer); resolve() })
      server.kill("SIGTERM")
    })
  }
  child = undefined
  if (home) await rm(home, { recursive: true, force: true })
})

async function open(page: Page) {
  const pending = page.waitForEvent("popup")
  await page.getByRole("button", { name: "Performance", exact: true }).click()
  const popup = await pending
  await popup.setViewportSize({ width: 520, height: 700 })
  const dialog = popup.getByRole("dialog", { name: "Recursive performance" })
  await expect(popup).toHaveTitle("Performance | Spec")
  return { popup, dialog }
}

async function get<T>(page: Page, api: string) {
  const token = new URLSearchParams(new URL(url).hash.slice(1)).get("token")
  const response = await page.request.get(new URL(`/api/${api}`, url).href, { headers: { Authorization: `Bearer ${token}` } })
  expect(response.ok()).toBe(true)
  return await response.json() as T
}

async function review(page: Page, checkInvalid = false) {
  await page.goto(url)
  const { popup, dialog } = await open(page)
  await dialog.getByLabel("Commit author name").fill("Fixture")
  await dialog.getByLabel("Commit author email").fill("fixture@example.invalid")
  const repository = dialog.getByLabel("GitHub repository URL")
  const draft = dialog.getByRole("button", { name: "Review recursive batch" })
  if (checkInvalid) {
    await repository.fill(`${repoURL}/tree/main`)
    await draft.click()
    await expect(dialog.getByRole("alert")).toContainText("only owner and repository")
    await expect(dialog.getByRole("button", { name: "Approve & run" })).toHaveCount(0)
    expect(await access(path.join(home, "github-reads")).then(() => true, () => false)).toBe(false)
  }
  await repository.fill("https://github.com/AI10xDev/spec.git")
  await draft.click()
  await expect(dialog).toContainText(`Attached GitHub repository: ${repoURL}`)
  await expect(dialog).toContainText("Batch: draft")
  await expect(popup.getByRole("region", { name: "Recursive cycle output" })).toContainText("No cycle output yet.")
  expect(await get(page, "files")).toEqual([])
  expect(await access(path.join(home, "launches")).then(() => true, () => false)).toBe(false)
  return { popup, dialog }
}

test("skips three detached builds from an older configuration and runs four GitHub cycles", async ({ page }) => {
  test.setTimeout(100000)
  const { execution, base, pinned, prior } = await start("passing", { foreign: 3 })
  const { popup, dialog } = await review(page, true)
  await expect(dialog).toContainText(`Base: ${base}`)
  expect(await readdir(execution)).toEqual([]) // Draft did not provision a checkout.

  // Advance the upstream after review; approval still uses the displayed SHA.
  await writeFile(path.join(upstream, "counter.txt"), "99\n")
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qam", "Unreviewed upstream advance")
  await dialog.getByRole("button", { name: "Approve & run" }).click()
  const output = popup.getByRole("region", { name: "Recursive cycle output" })
  const builder = output.getByLabel("Builder output", { exact: true })
  await expect(builder).toContainText("Fixture cycle 1 builder: 0", { timeout: 20000 })
  await expect(output.getByRole("heading", { name: "Cycle output · Cycle 1" })).toBeInViewport()
  await expect(builder).toBeInViewport()
  await expect(output).toContainText("3 older unresolved builds are skipped for repository conflict checks")
  await expect(dialog.getByRole("status", { name: "Batch progress" })).toContainText("0/1 cycles settled/reserved")
  const first = (await get<MaintenanceView>(page, "maintenance/sessions")).session!.cycle!.id
  await writeFile(path.join(home, "allow-cycle-1"), "")
  await expect(popup.getByLabel("Integrator output", { exact: true })).toContainText("Fixture cycle 1 integrator: 0", { timeout: 20000 })
  await writeFile(path.join(home, "allow-integrator"), "")
  await expect(popup.getByLabel("Local commit output", { exact: true })).toContainText("Fixture committing the validated local patch", { timeout: 20000 })
  await writeFile(path.join(home, "allow-commit"), "")

  await expect(dialog.getByRole("status", { name: "Batch progress" })).toContainText("Batch: exhausted · 4/4 cycles settled/reserved", { timeout: 45000 })
  const progress = await get<MaintenanceView>(page, "maintenance/sessions")
  expect(progress.session?.batch?.binding.task.base).toBe(base)
  expect(progress.session?.batch?.head).not.toBe(base)
  expect(progress.session?.batch?.clean_sweeps).toBe(2)
  const taskDir = path.join(pinned, ".spec-isolated")
  const task = path.join(taskDir, (await readdir(taskDir)).find(name => name !== ".leases")!)
  const taskGit = (...args: string[]) => execFileSync("git", ["-C", task, ...args], { encoding: "utf8" }).trim()
  expect(taskGit("rev-list", "--count", `${base}..HEAD`)).toBe("1")
  expect(taskGit("show", "HEAD:counter.txt")).toBe("1")
  expect(taskGit("show", "HEAD:change-note.txt")).toBe("Fixture verified the counter change.")
  expect(await get(page, `runs/${first}`)).toMatchObject({ continuable: false, approvable: false })
  expect(await readFile(path.join(home, "launches"), "utf8")).toBe("1 builder\n1 integrator\n2 builder\n3 builder\n4 builder\n")
  expect(await readFile(path.join(upstream, "counter.txt"), "utf8")).toBe("99\n")
  const active = await get<{ id: string }[]>(page, "runs")
  expect(active.map(run => run.id).sort()).toEqual(prior.map(run => run.id).sort())
  for (const run of prior) expect(await readFile(run.file, "utf8")).toBe(run.contents)
  await popup.getByText("Last cycle report — unverified").click()
  await expect(popup.getByText(/SPEC_RECURSIVE_REPORT_V1/).last()).toContainText("Fixture observed committed repository content")

  await popup.getByRole("button", { name: "Close Performance" }).click()
  const reopened = await open(page)
  await expect(reopened.dialog).toContainText("4/4 cycles settled/reserved")
  await expect(reopened.popup.getByLabel("Builder output", { exact: true })).toContainText("Fixture cycle 4 builder: 1")
  await reopened.popup.getByRole("combobox", { name: "Output cycle", exact: true }).selectOption(first)
  await expect(reopened.popup.getByRole("heading", { name: "Cycle output · Cycle 1" })).toBeInViewport()
  await expect(reopened.popup.getByLabel("Builder output", { exact: true })).toContainText("Fixture cycle 1 builder: 0")
  await expect(reopened.popup.getByLabel("Integrator output", { exact: true })).toContainText("Fixture cycle 1 integrator: 0")
  await expect(reopened.popup.getByLabel("Local commit output", { exact: true })).toContainText("Fixture committing the validated local patch")
  await reopened.popup.getByText("Cycle report — unverified", { exact: true }).click()
  await expect(reopened.popup.getByText(/SPEC_RECURSIVE_REPORT_V1/).last()).toContainText("Fixture validated 1")
})

test("two repeated partial cycles pause without spending the rest of the budget", async ({ page }) => {
  test.setTimeout(55000)
  const { base } = await start("stalled")
  const { dialog, popup } = await review(page)
  await dialog.getByRole("button", { name: "Approve & run" }).click()
  await expect(popup.getByLabel("Builder output", { exact: true })).toContainText("Fixture cycle 1 builder: 0", { timeout: 20000 })
  await writeFile(path.join(home, "allow-cycle-1"), "")
  await expect(dialog.getByRole("status", { name: "Batch progress" })).toContainText("Batch: stalled · 2/2 cycles settled/reserved", { timeout: 17000 })
  await expect(dialog.getByText(/two consecutive cycles made no material progress/i)).toBeVisible()
  await expect.poll(async () => (await get<MaintenanceView>(page, "maintenance/sessions")).session?.status).toBe("retained")
  const session = (await get<MaintenanceView>(page, "maintenance/sessions")).session!
  expect(session.batch!.head).toBe(base)
  expect(session.batch!.clean_sweeps).toBe(0)
  expect(session.cycle).toBeNull()
  expect(await readFile(path.join(home, "launches"), "utf8")).toBe("1 builder\n2 builder\n")
})

test("a proposed fix requiring review pauses after its Builder and preserves the report", async ({ page }) => {
  test.setTimeout(55000)
  await start("review")
  const { dialog, popup } = await review(page)
  await dialog.getByRole("button", { name: "Approve & run" }).click()
  await expect(popup.getByLabel("Builder output", { exact: true })).toContainText("Fixture cycle 1 builder: 0", { timeout: 20000 })
  await writeFile(path.join(home, "allow-cycle-1"), "")
  await expect(dialog.getByRole("status", { name: "Batch progress" })).toContainText("Batch: blocked · 0/1 cycles settled/reserved", { timeout: 17000 })
  await expect(dialog.getByText(/proposed fix requires review/i)).toBeVisible()
  await popup.getByText("Last cycle report — unverified").click()
  await expect(popup.getByText(/Fixture finding requiring review/).last()).toBeVisible()
  expect(await readFile(path.join(home, "launches"), "utf8")).toBe("1 builder\n")
})

test("a rollover limit after settled cycles remains visible and does not launch another cycle", async ({ page }) => {
  test.setTimeout(80000)
  await start("abort")
  const { popup, dialog } = await review(page)
  await dialog.getByRole("button", { name: "Approve & run" }).click()
  await expect(popup.getByLabel("Builder output", { exact: true })).toContainText("Fixture cycle 1 builder: 0", { timeout: 20000 })
  await writeFile(path.join(home, "allow-cycle-1"), "")
  await expect(dialog.getByRole("status", { name: "Batch progress" })).toContainText("Batch: blocked · 2/3 cycles settled/reserved", { timeout: 40000 })
  const diagnostic = popup.getByLabel("Runner rollover diagnostic")
  await expect(diagnostic).toContainText("2 successors (per-session token budget)")
  await expect(diagnostic).toContainText("separate from the number of Performance cycles")
  await expect.poll(async () => (await get<MaintenanceView>(page, "maintenance/sessions")).session?.status, { timeout: 15000 }).toBe("retained")
  await expect(popup.getByText(/before producing a cycle report/)).toBeVisible()
  expect(await readFile(path.join(home, "launches"), "utf8")).toBe("1 builder\n2 builder\n3 builder\n")
})

test("a matching unresolved build still blocks admission before fetching the pinned source", async ({ page }) => {
  test.setTimeout(50000)
  const { execution } = await start("passing", { foreign: 3, current: 1 })
  const { popup, dialog } = await review(page)
  await dialog.getByRole("button", { name: "Approve & run" }).click()
  const output = popup.getByRole("region", { name: "Recursive cycle output" })
  await expect(output.getByText(/Waiting for 1 active or unresolved run/)).toBeInViewport({ timeout: 15000 })
  await expect(output).toContainText("3 older unresolved builds are skipped for repository conflict checks")
  await expect(output).toContainText("No cycle output yet.")
  await expect(dialog.getByRole("status", { name: "Batch progress" })).toContainText("0/0 cycles settled/reserved")
  expect((await get<MaintenanceView>(page, "maintenance/sessions")).cycle_wait).toMatchObject({
    blocking_runs: 1, configuration_mismatches: 0,
  })
  expect(await readdir(execution)).toEqual([])
  expect(await access(path.join(home, "launches")).then(() => true, () => false)).toBe(false)
})

test("an older SSH alias cannot bypass the pinned repository's remote lease", async ({ page }) => {
  test.setTimeout(50000)
  const { remoteRecord, prior } = await start("passing", { foreign: 1, aliasOfPinnedSource: true })
  const { dialog } = await review(page)
  await dialog.getByRole("button", { name: "Approve & run" }).click()
  await expect(dialog.getByRole("status", { name: "Batch progress" })).toContainText("Batch: blocked · 0/1 cycles settled/reserved", { timeout: 20000 })
  expect(await access(path.join(home, "launches")).then(() => true, () => false)).toBe(false)
  expect(await readFile(remoteRecord!.file, "utf8")).toBe(remoteRecord!.contents)
  expect(await access(path.join(path.dirname(remoteRecord!.file), "maintenance-owner.json")).then(() => true, () => false)).toBe(false)
  expect(await readFile(prior[0].file, "utf8")).toBe(prior[0].contents)
})

test("older builds still count toward the backend's overall run limit", async ({ page }) => {
  test.setTimeout(50000)
  const { execution } = await start("passing", { foreign: 16 })
  const { popup, dialog } = await review(page)
  await dialog.getByRole("button", { name: "Approve & run" }).click()
  await expect(popup.getByRole("region", { name: "Recursive cycle output" })).toContainText("Waiting for capacity under the 16-run limit.", { timeout: 15000 })
  expect((await get<MaintenanceView>(page, "maintenance/sessions")).cycle_wait).toMatchObject({
    blocking_runs: 0, run_limit: 16,
  })
  expect(await readdir(execution)).toEqual([])
})

test("can revoke approval while the initial GitHub fetch is still pending", async ({ page }) => {
  test.setTimeout(55000)
  const { execution } = await start("passing")
  const { dialog } = await review(page)
  const hold = path.join(home, "hold-fetch")
  await writeFile(hold, "")
  await dialog.getByRole("button", { name: "Approve & run" }).click()
  await expect.poll(() => access(path.join(home, "fetch-entered")).then(() => true, () => false)).toBe(true)
  await dialog.getByRole("button", { name: "Cancel recursive batch" }).click()
  await expect(dialog).toContainText("Batch: cancelled · 0/0 cycles settled/reserved")
  await rm(hold)
  const cache = path.join(execution, ".spec-isolated", "github")
  await expect.poll(async () => (await readdir(cache)).some(name => /^[a-f0-9]{64}$/.test(name))).toBe(true)
  const state = await get<MaintenanceView>(page, "maintenance/sessions")
  expect(state.session?.cycle).toBeNull()
  expect(state.session?.status).toBe("off")
  expect(state.session?.batch?.status).toBe("cancelled")
  expect(await access(path.join(home, "launches")).then(() => true, () => false)).toBe(false)
})

test("public AI10xDev/spec can be pinned and reviewed without touching upstream", async ({ page }) => {
  test.skip(process.env.SPEC_TEST_PUBLIC_GITHUB !== "1", "Explicit opt-in for a public GitHub read")
  test.setTimeout(90000)
  await start("live")
  const { popup, dialog } = await review(page)
  await expect(dialog).toContainText(/Base: [a-f0-9]{40}/)
  await dialog.getByRole("button", { name: "Approve & run" }).click()
  await expect(popup.getByLabel("Builder output", { exact: true })).toContainText("Fixture cycle 1 builder: read pinned README.md", { timeout: 30000 })
  await writeFile(path.join(home, "allow-cycle-1"), "")
  await expect(dialog).toContainText("Batch: exhausted · 2/2 cycles settled/reserved", { timeout: 30000 })
})
