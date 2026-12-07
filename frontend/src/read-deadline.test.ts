import { afterEach, describe, expect, it, vi } from "vitest"
import { READ_TIMEOUT_MS, readWithDeadline } from "./read-deadline"

afterEach(() => vi.useRealTimers())

function stalled(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason)
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  })
}

describe("read deadlines", () => {
  it("aborts a stalled read and releases its timer", async () => {
    vi.useFakeTimers()
    const result = expect(readWithDeadline(stalled)).rejects.toThrow("Server read timed out")
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS)
    await result
    expect(vi.getTimerCount()).toBe(0)
  })

  it("propagates cleanup cancellation without misreporting a timeout", async () => {
    vi.useFakeTimers()
    const parent = new AbortController()
    const reason = new Error("Polling restarted")
    const result = expect(readWithDeadline(stalled, parent.signal)).rejects.toBe(reason)
    parent.abort(reason)
    await result
    expect(vi.getTimerCount()).toBe(0)
  })

  it("honors an already aborted owner", async () => {
    vi.useFakeTimers()
    const parent = new AbortController()
    parent.abort(new Error("Unmounted"))
    await expect(readWithDeadline(stalled, parent.signal)).rejects.toThrow("Unmounted")
    expect(vi.getTimerCount()).toBe(0)
  })

  it("cleans up after success and preserves genuine errors", async () => {
    vi.useFakeTimers()
    const parent = new AbortController()
    const remove = vi.spyOn(parent.signal, "removeEventListener")
    await expect(readWithDeadline(async () => "fresh log", parent.signal)).resolves.toBe("fresh log")
    const error = Object.assign(new Error("Unauthorized"), { status: 401 })
    await expect(readWithDeadline(async () => { throw error })).rejects.toBe(error)
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function))
    expect(vi.getTimerCount()).toBe(0)
  })
})
