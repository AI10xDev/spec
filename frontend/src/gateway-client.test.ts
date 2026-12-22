import { afterEach, describe, expect, it, vi } from "vitest"
import { GatewayClient } from "./gateway-client"
import { gatewayAddress, GATEWAY_PROTOCOL, MAX_PENDING, supportedOperation } from "./gateway-protocol"

class Wire {
  protocol = GATEWAY_PROTOCOL
  bufferedAmount = 0
  onopen?: () => void
  onerror?: () => void
  onclose?: () => void
  onmessage?: (event: { data: string }) => void
  sent: Record<string, unknown>[] = []
  close = vi.fn()
  send(text: string) { this.sent.push(JSON.parse(text)) }
  message(body: unknown) { this.onmessage?.({ data: JSON.stringify(body) }) }
}

function setup() {
  const wires: Wire[] = []
  const client = new GatewayClient("wss://spec.example/gateway", () => {
    const socket = new Wire()
    wires.push(socket)
    return socket as unknown as WebSocket
  })
  client.authenticate("demo-fixture-token")
  return { client, wires, wire: wires[0] }
}

function ready(wire: Wire, workspace = "synthetic") {
  wire.onopen?.()
  wire.message({ type: "ready", workspace })
}

afterEach(() => vi.useRealTimers())

describe("gateway contract", () => {
  it("normalizes only trusted-form secure addresses", () => {
    expect(gatewayAddress(" wss://SPEC.example:443/workspace ")).toBe("wss://spec.example/workspace")
    for (const url of ["ws://localhost", "https://spec.example", "wss:///spec.example", "wss://", "wss://name:password@host", "wss://host?", "wss://host#", "wss://a\\@b"]) {
      expect(() => gatewayAddress(url)).toThrow()
    }
  })

  it("rejects forwarding, unknown methods and path traversal", () => {
    expect(supportedOperation("PUT", "/files/name%20with%20spaces.md")).toBe(true)
    expect(supportedOperation("GET", "/files/demo.md/run?read=1")).toBe(true)
    for (const path of ["//evil.example", "http://evil.example", "/shell", "/files/%2f", "/files/%2e%2e", "/files/../run", "/files/a#x"]) {
      expect(supportedOperation("GET", path)).toBe(false)
    }
    expect(supportedOperation("CONNECT", "/files")).toBe(false)
  })

  it("requires both subprotocol agreement and authenticated readiness", async () => {
    const { client, wire } = setup()
    await expect(client.request("/files")).rejects.toThrow("Nothing was sent")
    wire.onopen?.()
    expect(client.snapshot().phase).toBe("authenticating")
    expect(wire.sent).toEqual([{ type: "authenticate", token: "demo-fixture-token" }])
    wire.message({ type: "denied" })
    expect(client.snapshot().message).toMatch(/rejected/)
    await expect(client.request("/files")).rejects.toThrow("not connected")
    client.authenticate("other-token")
    client.disconnect()
    const other = setup()
    other.wire.protocol = "other"
    other.wire.onopen?.()
    expect(other.client.snapshot().message).toMatch(/Unsupported/)
    expect(other.wire.sent).toEqual([])
  })

  it("correlates out-of-order success and status/error responses", async () => {
    const { client, wire } = setup()
    ready(wire)
    const files = client.request("/files")
    const config = client.request("/config")
    wire.message({ type: "response", id: wire.sent[2].id, status: 403, body: { error: "Denied" } })
    wire.message({ type: "response", id: wire.sent[1].id, status: 200, body: ["demo"] })
    await expect(config).rejects.toMatchObject({ status: 403, message: "Denied" })
    await expect(files).resolves.toEqual(["demo"])
    client.disconnect()
  })

  it("cancels only reads on abort, ignores late replies and enforces a pending limit", async () => {
    const { client, wire } = setup()
    ready(wire)
    const abort = new AbortController()
    const read = client.request("/files", undefined, "GET", abort.signal)
    const write = client.request("/runs", {}, "POST", abort.signal)
    abort.abort()
    await expect(read).rejects.toMatchObject({ name: "AbortError" })
    await expect(write).rejects.toThrow("outcome is unknown")
    expect(wire.sent.at(-1)).toEqual({ type: "cancel-read", id: wire.sent[1].id })
    wire.message({ type: "response", id: wire.sent[1].id, status: 200, body: null })
    const pending = Array.from({ length: MAX_PENDING }, () => client.request("/files").catch(error => error.message))
    await expect(client.request("/config")).rejects.toThrow("Too many")
    client.disconnect()
    expect(await Promise.all(pending)).toEqual(Array(MAX_PENDING).fill("Gateway read interrupted. Refresh after reconnecting."))
  })

  it("reconnects without replay and refuses workspace reassociation", async () => {
    vi.useFakeTimers()
    const { client, wires, wire } = setup()
    ready(wire)
    const build = client.request("/runs", {})
    const read = client.request("/files")
    wire.onclose?.()
    await expect(build).rejects.toThrow("outcome is unknown")
    await expect(read).rejects.toThrow("read interrupted")
    await vi.advanceTimersByTimeAsync(500)
    ready(wires[1])
    expect(wires[1].sent.map(frame => frame.type)).toEqual(["authenticate"])
    const refreshed = client.request("/files")
    wire.message({ type: "response", id: wires[1].sent[1].id, status: 200, body: "stale" })
    wires[1].message({ type: "response", id: wires[1].sent[1].id, status: 200, body: "fresh" })
    await expect(refreshed).resolves.toBe("fresh")
    wires[1].onclose?.()
    await vi.advanceTimersByTimeAsync(500)
    ready(wires[2], "different-workspace")
    expect(client.snapshot().message).toMatch(/workspace changed/)
    client.disconnect()
  })

  it("uses a bounded watchdog and reconnect budget", async () => {
    vi.useFakeTimers()
    const { client, wires, wire } = setup()
    ready(wire)
    client.checkHealth()
    expect(wire.sent.at(-1)?.type).toBe("ping")
    await vi.advanceTimersByTimeAsync(10_000 + 500 + 10_000 + 1500 + 10_000 + 4000 + 10_000)
    expect(wires).toHaveLength(4)
    expect(client.snapshot().phase).toBe("error")
    client.disconnect()
  })
})
