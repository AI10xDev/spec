import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const temporary: string[] = []

afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("run-spec", () => {
  test("preserves the separate repository-save agent invocation", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "run-goal-"))
    temporary.push(directory)

    const bin = path.join(directory, "bin")
    const project = path.join(directory, "project with spaces")
    const specName = "goal spec.md"
    const spec = path.join(project, specName)
    const capture = path.join(directory, "capture")
    mkdirSync(bin)
    mkdirSync(project)
    writeFileSync(spec, "Build the requested service.\n")
    writeFileSync(path.join(bin, "opencode-source"), '#!/usr/bin/env bash\nprintf "%s\\n" "$PWD" "$@" > "$CAPTURE"\n')
    chmodSync(path.join(bin, "opencode-source"), 0o755)

    const result = Bun.spawnSync(["bash", path.join(root, "script/run-spec.sh"), specName], {
      cwd: project,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        CAPTURE: capture,
        SPEC_BUILD_INVOCATION: "repository-save",
        SPEC_SESSION_DIR: undefined,
      },
    })

    expect(result.exitCode).toBe(0)
    expect(readFileSync(capture, "utf8").split("\n")).toEqual([
      root,
      "run",
      "--thinking",
      "--dir",
      project,
      "--agent",
      "build",
      "Build the requested service.",
      "",
    ])
  })

  test.each([undefined, "ses_Continue123"])("routes snapshots and continuation %s to supervision", (session) => {
    const directory = mkdtempSync(path.join(tmpdir(), "run-supervised-"))
    temporary.push(directory)
    const bin = path.join(directory, "bin")
    mkdirSync(bin)
    writeFileSync(path.join(directory, "spec with spaces.md"), "Keep all trailing newlines.\n\n")
    const capture = path.join(directory, "capture")
    writeFileSync(
      path.join(bin, "bun"),
      '#!/usr/bin/env bash\nprintf "%s\\n" "$PWD" "$SPEC_BUILD_SUPERVISED" "$@" > "$CAPTURE"\nexit 17\n',
    )
    chmodSync(path.join(bin, "bun"), 0o755)
    const result = Bun.spawnSync(["bash", path.join(root, "script/run-spec.sh"), "spec with spaces.md"], {
      cwd: directory,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        CAPTURE: capture,
        SPEC_BUILD_INVOCATION: "build",
        SPEC_BUILD_SUPERVISED: "0",
        SPEC_BUILD_SESSION_ID: session,
        SPEC_SESSION_DIR: undefined,
      },
    })
    expect(result.exitCode).toBe(17)
    expect(readFileSync(capture, "utf8").split("\n")).toEqual([
      directory,
      "1",
      path.join(root, "script/spec-supervisor.ts"),
      directory,
      "spec with spaces.md",
      ...(session ? [session] : []),
      "",
    ])
  })

  test("does not silently downgrade a supervised build into a legacy inbox", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "run-supervised-inbox-"))
    temporary.push(directory)
    writeFileSync(path.join(directory, "spec.md"), "snapshot")
    const result = Bun.spawnSync(["bash", path.join(root, "script/run-spec.sh"), "spec.md"], {
      cwd: directory,
      env: { ...process.env, SPEC_SESSION_DIR: directory, SPEC_BUILD_SUPERVISED: "1" },
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain("not a legacy editor inbox")
  })

  test.each([
    { args: [], error: "Usage:" },
    { args: ["one", "two"], error: "Usage:" },
    { args: ["missing.md"], error: "Spec file does not exist: missing.md" },
  ])("rejects invalid input without launching the agent", ({ args, error }) => {
    const directory = mkdtempSync(path.join(tmpdir(), "run-goal-invalid-"))
    temporary.push(directory)

    const result = Bun.spawnSync(["bash", path.join(root, "script/run-spec.sh"), ...args], {
      cwd: directory,
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain(error)
  })
})
