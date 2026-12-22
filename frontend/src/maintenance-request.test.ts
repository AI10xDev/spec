import { afterEach, describe, expect, it, vi } from "vitest"
import { maintenanceRequest, maintenanceOperations } from "./maintenance-request"

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe("maintenance response deadlines", () => {
  it("bounds a client that ignores AbortSignal, without resubmission", async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    let settle!: (value: string) => void
    const operation = vi.fn((s: AbortSignal) => { signal = s; return new Promise<string>(resolve => { settle = resolve }) })
    const result = maintenanceRequest(operation)
    const rejected = expect(result).rejects.toThrow("response timed out")
    await vi.advanceTimersByTimeAsync(30000)
    await rejected
    expect(signal?.aborted).toBe(true)
    settle("late success")
    await Promise.resolve()
    expect(operation).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("clears its deadline after success or immediate rejection", async () => {
    vi.useFakeTimers()
    await expect(maintenanceRequest(async () => "confirmed")).resolves.toBe("confirmed")
    await expect(maintenanceRequest(async () => { throw new Error("offline") })).rejects.toThrow("offline")
    expect(vi.getTimerCount()).toBe(0)
  })

  it("ends a retired read promptly even if its transport ignores cleanup", async () => {
    vi.useFakeTimers()
    const close = new AbortController()
    let signal: AbortSignal | undefined
    const request = maintenanceRequest(s => { signal = s; return new Promise<never>(() => {}) }, undefined, close.signal)
    close.abort()
    await expect(request).rejects.toMatchObject({ name: "AbortError" })
    expect(signal?.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("persists only an uncertainty flag and tolerates unavailable browser storage", () => {
    const values = new Map<string, string>()
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => values.get(key),
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    })
    const store = maintenanceOperations("test")
    const write = store.begin("true")!
    expect(store.getSnapshot()).toEqual({ active: write, marker: "true" })
    expect([...values.values()]).toEqual(["true"])
    expect(maintenanceOperations("test").getSnapshot()).toEqual({ active: null, marker: "true" })
    store.settle(write, true)
    expect(store.getSnapshot()).toEqual({ active: null, marker: "" })
    expect(values.size).toBe(0)
    vi.stubGlobal("sessionStorage", { getItem() { throw new Error("disabled") }, setItem() { throw new Error("disabled") }, removeItem() { throw new Error("disabled") } })
    const unknown = store.begin("true")!
    store.settle(unknown, false)
    expect(store.getSnapshot()).toEqual({ active: null, marker: "true" })
  })

  it("does not let a superseded draft settle a newer cancellation", () => {
    const store = maintenanceOperations("test")
    const firstObserver = vi.fn()
    const close = store.subscribe(firstObserver)
    const draft = store.begin("batch-id")!
    close()
    const reopened = vi.fn()
    store.subscribe(reopened)
    expect(store.begin("another-batch")).toBeNull()
    expect(store.begin("another-batch", true)).toBeNull()
    const cancel = store.begin("batch-id", true)!
    expect(store.begin("batch-id", true)).toBeNull()
    store.settle(draft, true)
    expect(store.getSnapshot()).toEqual({ active: cancel, marker: "batch-id" })
    store.settle(cancel, false)
    expect(store.getSnapshot()).toEqual({ active: null, marker: "batch-id" })
    expect(firstObserver).toHaveBeenCalledTimes(1)
    expect(reopened).toHaveBeenCalledTimes(2)
  })

  it("only clears the exact idle recovery marker", () => {
    const values = new Map<string, string>()
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => values.get(key),
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    })
    const store = maintenanceOperations("test")
    const write = store.begin("initial-bind")!
    expect(store.clearIdleMarker("initial-bind")).toBe(false)
    store.settle(write, false)
    expect(store.clearIdleMarker("true")).toBe(false)
    expect(store.clearIdleMarker("initial-bind")).toBe(true)
    expect(maintenanceOperations("test").getSnapshot().marker).toBe("")
  })
})
