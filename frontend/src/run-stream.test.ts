import { afterEach, expect, test, vi } from "vitest"
import { streamRun } from "./run-stream"

class Socket {
  static sockets: Socket[] = []
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  onclose?: () => void
  onerror?: () => void
  send = vi.fn()
  close = vi.fn(() => this.onclose?.())
  constructor(public url: URL) { Socket.sockets.push(this) }
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); Socket.sockets = [] })

async function fixture() {
  vi.useFakeTimers()
  vi.stubGlobal("location", { href: "https://spec.example/", protocol: "https:" })
  vi.stubGlobal("WebSocket", Socket)
  const api = vi.fn().mockResolvedValue({ ticket: "one-use-ticket" })
  const receive = vi.fn(), unavailable = vi.fn()
  const stop = streamRun(api, "run-1", false, receive, unavailable)
  await Promise.resolve()
  return { api, receive, unavailable, stop, socket: Socket.sockets[0] }
}
function event(sequence: number, id = "run-1") {
  return { data: JSON.stringify({ sequence, snapshot: { type: "snapshot", transport: "wss", run: { id, name: "a.md", output: "hello €", status: "running", recoverable: true } } }) }
}
test("authenticates in first frame, never URL, and fences duplicate or stale events", async () => {
  const { socket, receive, stop } = await fixture()
  expect(socket.url.href).toBe("wss://spec.example/api/events")
  socket.onopen?.()
  expect(socket.send).toHaveBeenCalledWith('{"ticket":"one-use-ticket"}')
  socket.onmessage?.(event(1))
  socket.onmessage?.(event(1))
  socket.onmessage?.(event(0))
  expect(receive).toHaveBeenCalledTimes(1)
  stop()
  socket.onmessage?.(event(2))
  expect(receive).toHaveBeenCalledTimes(1)
})
test("reconnect mints a fresh ticket and replaces rather than appends replay", async () => {
  const { socket, api, receive, unavailable, stop } = await fixture()
  socket.onmessage?.(event(9))
  socket.onclose?.()
  expect(unavailable).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(500)
  expect(api).toHaveBeenCalledTimes(2)
  Socket.sockets[1].onmessage?.(event(1))
  expect(receive).toHaveBeenCalledTimes(2)
  expect(receive.mock.calls[1][0].output).toBe("hello €")
  stop()
})
test("wrong run or malformed messages never reach the reducer", async () => {
  const { socket, receive, unavailable, stop } = await fixture()
  socket.onmessage?.(event(1, "stale-run"))
  expect(receive).not.toHaveBeenCalled()
  expect(unavailable).toHaveBeenCalled()
  stop()
})
