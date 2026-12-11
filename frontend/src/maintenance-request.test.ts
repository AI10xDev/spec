import { afterEach, describe, expect, it, vi } from "vitest"
import { maintenanceRequest, hasUncertainMaintenanceOperation, markMaintenanceUncertain } from "./maintenance-request"

afterEach(() => { vi.useRealTimers(); markMaintenanceUncertain(false); vi.unstubAllGlobals() })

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

  it("persists only an uncertainty flag and tolerates unavailable browser storage", () => {
    const values = new Map<string, string>()
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => values.get(key),
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    })
    markMaintenanceUncertain(true)
    expect(hasUncertainMaintenanceOperation()).toBe(true)
    expect([...values.values()]).toEqual(["true"])
    markMaintenanceUncertain(false)
    expect(hasUncertainMaintenanceOperation()).toBe(false)
    vi.stubGlobal("sessionStorage", { getItem() { throw new Error("disabled") }, setItem() { throw new Error("disabled") }, removeItem() { throw new Error("disabled") } })
    markMaintenanceUncertain(true)
    expect(hasUncertainMaintenanceOperation()).toBe(true)
  })
})
