import { describe, expect, it, vi } from "vitest"
import { conversationKey, sessionContext, type ChatApi } from "./chat-context"
import type { Output } from "./tabs"
const run: Output = { id: "one", name: "spec.md", status: "running", output: "private log", truncated: false, recoverable: true }
const api = (result: Output | null): ChatApi => async <T>() => result as T

describe("optional session output", () => {
  it("distinguishes known run, no run and unavailable lookup", async () => {
    const signal = new AbortController().signal
    expect(conversationKey(await sessionContext(api(run), "/run", signal))).toBe("run:one")
    expect(conversationKey(await sessionContext(api(null), "/run", signal))).toBe("none")
    for (const output of [{ ...run, status: "unavailable: SSH" }, { ...run, transportUnavailable: true }]) {
      expect(await sessionContext(api(output), "/run", signal)).toEqual({ kind: "unavailable", output: null })
    }
    expect(await sessionContext(async () => { throw new Error("Offline") }, "/run", signal)).toEqual({ kind: "unavailable", output: null })
  })
  it.each([401, 403])("never treats HTTP %s as a successful fallback", async (status) => {
    const error = Object.assign(new Error("Authentication required"), { status })
    await expect(sessionContext(async () => { throw error }, "/run", new AbortController().signal)).rejects.toBe(error)
  })
  it("aborts timed out network I/O and returns no cached output", async () => {
    vi.useFakeTimers()
    try {
      let signal: AbortSignal | undefined
      const pending: ChatApi = (_path, _body, _method, next) => new Promise((_resolve, reject) => {
        signal = next
        next!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })
      })
      const result = sessionContext(pending, "/run/log", new AbortController().signal)
      await vi.advanceTimersByTimeAsync(3000)
      expect(signal?.aborted).toBe(true)
      expect(await result).toEqual({ kind: "unavailable", output: null })
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })
  it("propagates abandonment even if a late API ignores cancellation", async () => {
    const controller = new AbortController()
    let finish!: (value: Output) => void
    const result = sessionContext((() => new Promise<Output>((resolve) => { finish = resolve })) as ChatApi, "/run", controller.signal)
    controller.abort()
    finish(run)
    await expect(result).rejects.toMatchObject({ name: "AbortError" })
  })
})
