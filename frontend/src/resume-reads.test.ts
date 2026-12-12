import { afterEach, expect, it, vi } from "vitest"
import { observeReadResume } from "./resume-reads"

afterEach(() => vi.useRealTimers())

function windowFixture() {
  const target = Object.assign(new EventTarget(), {
    document: Object.assign(new EventTarget(), { hidden: false }),
    setTimeout: vi.fn((callback: () => void, delay: number) => setTimeout(callback, delay)),
    clearTimeout: vi.fn((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer)),
  })
  return { target, window: target as unknown as Window }
}

for (const event of ["focus", "online", "pageshow", "visibilitychange"]) {
  it(`resumes reads on ${event} using the visible source window's timer`, () => {
    vi.useFakeTimers()
    const { target, window } = windowFixture()
    const resume = vi.fn()
    const stop = observeReadResume(window, resume)
    const source = event === "visibilitychange" ? target.document : target
    source.dispatchEvent(new Event(event))
    expect(target.setTimeout).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(100)
    expect(resume).toHaveBeenCalledOnce()
    stop()
    expect(vi.getTimerCount()).toBe(0)
  })
}

it("coalesces multiple wake events without starting overlapping refreshes", () => {
  vi.useFakeTimers()
  const { target, window } = windowFixture()
  const resume = vi.fn()
  const stop = observeReadResume(window, resume)
  target.dispatchEvent(new Event("focus"))
  target.document.dispatchEvent(new Event("visibilitychange"))
  target.dispatchEvent(new Event("online"))
  vi.advanceTimersByTime(100)
  expect(resume).toHaveBeenCalledOnce()
  stop()
})

it("ignores hidden windows, including ones hidden before the wake timer runs", () => {
  vi.useFakeTimers()
  const { target, window } = windowFixture()
  const resume = vi.fn()
  const stop = observeReadResume(window, resume)
  target.dispatchEvent(new Event("focus"))
  target.document.hidden = true
  vi.advanceTimersByTime(100)
  target.document.dispatchEvent(new Event("visibilitychange"))
  target.dispatchEvent(new Event("online"))
  vi.advanceTimersByTime(100)
  expect(resume).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
  stop()
})

it("removes listeners and pending timers when the window is restored or closed", () => {
  vi.useFakeTimers()
  const { target, window } = windowFixture()
  const resume = vi.fn()
  const stop = observeReadResume(window, resume)
  target.dispatchEvent(new Event("focus"))
  stop()
  for (const event of ["focus", "online", "pageshow"]) target.dispatchEvent(new Event(event))
  target.document.dispatchEvent(new Event("visibilitychange"))
  vi.advanceTimersByTime(100)
  expect(resume).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})
