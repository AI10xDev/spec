import { frameSize, gatewayAddress, GATEWAY_PROTOCOL, MAX_FRAME, MAX_PENDING, supportedOperation } from "./gateway-protocol"
import { responseError } from "./transport"
import type { Api } from "./transport"

type Phase = "disconnected" | "connecting" | "authenticating" | "connected" | "reconnecting" | "error"
type Status = { phase: Phase; message: string }
type Pending = { read: boolean; resolve: (body: unknown) => void; reject: (reason: unknown) => void; dispose: () => void }
const RECONNECT_DELAYS = [500, 1500, 4000]
const HANDSHAKE_MS = 10_000
const HEARTBEAT_MS = 20_000

export class GatewayClient {
  readonly address: string
  private socket?: WebSocket
  private secret = ""
  private workspace?: string
  private attempts = 0
  private sequence = 0
  private heartbeat?: number
  private timer?: ReturnType<typeof setTimeout>
  private watchdog?: ReturnType<typeof setTimeout>
  private listeners = new Set<() => void>()
  private pending = new Map<number, Pending>()
  private status: Status = { phase: "disconnected", message: "Disconnected" }

  constructor(address: string, private readonly dial = (url: string) => new WebSocket(url, GATEWAY_PROTOCOL)) {
    this.address = gatewayAddress(address)
  }

  snapshot = () => this.status
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private set(phase: Phase, message: string) {
    this.status = { phase, message }
    for (const listener of this.listeners) listener()
  }

  authenticate(secret: string) {
    if (this.socket || this.timer || this.workspace) throw new Error("Disconnect before starting a new gateway session.")
    if (!secret.trim() || secret.length > 4096) throw new Error("Enter the access token issued for this gateway (up to 4096 characters).")
    this.secret = secret
    this.attempts = 0
    this.open()
  }

  disconnect = () => {
    this.close()
    this.secret = ""
    this.workspace = undefined
    this.set("disconnected", "Disconnected. Remote jobs were not cancelled.")
  }

  private close() {
    clearTimeout(this.timer)
    clearTimeout(this.watchdog)
    this.timer = this.watchdog = undefined
    this.heartbeat = undefined
    const socket = this.socket
    this.socket = undefined
    socket?.close()
    for (const [id, pending] of this.pending) {
      this.pending.delete(id)
      pending.dispose()
      pending.reject(new Error(pending.read ? "Gateway read interrupted. Refresh after reconnecting." : "Gateway request interrupted; its outcome is unknown. Check workspace state before retrying."))
    }
  }

  private fail(message: string, reconnect = false) {
    this.close()
    if (reconnect && this.workspace && this.secret && this.attempts < RECONNECT_DELAYS.length) {
      const delay = RECONNECT_DELAYS[this.attempts++]
      this.set("reconnecting", `${message} Reconnecting…`)
      this.timer = setTimeout(() => { this.timer = undefined; this.open() }, delay)
    } else {
      this.secret = ""
      this.set("error", message)
    }
  }

  private open() {
    this.set(this.attempts ? "reconnecting" : "connecting", "Opening secure gateway connection…")
    let socket: WebSocket
    try { socket = this.dial(this.address) } catch { this.fail("Could not open the gateway connection.", true); return }
    this.socket = socket
    this.watchdog = setTimeout(() => this.fail("Gateway authentication timed out.", true), HANDSHAKE_MS)
    socket.onopen = () => {
      if (this.socket !== socket) return
      if (socket.protocol !== GATEWAY_PROTOCOL) { this.fail("Unsupported gateway protocol."); return }
      this.set("authenticating", "Authenticating with the gateway…")
      try { socket.send(JSON.stringify({ type: "authenticate", token: this.secret })) } catch { this.fail("Gateway connection interrupted.", true) }
    }
    socket.onclose = () => { if (this.socket === socket) this.fail("Gateway connection closed.", true) }
    socket.onerror = () => { if (this.socket === socket) this.fail("Gateway unavailable. Check the address, TLS certificate and network.", true) }
    socket.onmessage = ({ data }) => {
      if (this.socket !== socket) return
      if (typeof data !== "string" || frameSize(data) > MAX_FRAME) { this.fail("Invalid or oversized gateway message."); return }
      let message
      try { message = JSON.parse(data) } catch { this.fail("Invalid gateway message."); return }
      if (this.status.phase === "authenticating") {
        if (message?.type === "denied") { this.fail("Gateway authentication rejected."); return }
        if (message?.type !== "ready" || typeof message.workspace !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(message.workspace)) {
          this.fail("Invalid gateway authentication response."); return
        }
        if (this.workspace && this.workspace !== message.workspace) { this.fail("The gateway workspace changed. Disconnect before opening the new workspace."); return }
        this.workspace = message.workspace
        this.attempts = 0
        clearTimeout(this.watchdog)
        this.heartbeatLater()
        this.set("connected", "Connected")
        return
      }
      if (this.status.phase !== "connected") { this.fail("Unexpected gateway message."); return }
      if (message?.type === "expired") { this.fail("Gateway session expired. Disconnect and sign in again."); return }
      if (message?.type === "pong" && this.heartbeat !== undefined && message.id === this.heartbeat) {
        this.heartbeat = undefined
        clearTimeout(this.watchdog)
        this.heartbeatLater()
        return
      }
      if (message?.type !== "response" || !Number.isSafeInteger(message.id) || !Number.isInteger(message.status) || message.status < 200 || message.status > 599 || !Object.hasOwn(message, "body")) {
        this.fail("Invalid gateway response."); return
      }
      const pending = this.pending.get(message.id)
      if (!pending) return // A locally aborted read may still have a response in flight.
      this.pending.delete(message.id)
      pending.dispose()
      if (message.status < 300) pending.resolve(message.body)
      else pending.reject(responseError(message.status, message.body))
    }
  }

  private heartbeatLater() {
    this.timer = setTimeout(() => { this.timer = undefined; this.checkHealth() }, HEARTBEAT_MS)
  }

  checkHealth = () => {
    const socket = this.socket
    if (this.status.phase !== "connected" || !socket || this.heartbeat !== undefined) return
    clearTimeout(this.timer)
    this.timer = undefined
    this.heartbeat = ++this.sequence
    this.watchdog = setTimeout(() => this.fail("Gateway did not respond to its health check.", true), HANDSHAKE_MS)
    try { socket.send(JSON.stringify({ type: "ping", id: this.heartbeat })) } catch { this.fail("Gateway connection interrupted.", true) }
  }

  request: Api = async <T>(path: string, body?: unknown, method = "POST", signal?: AbortSignal): Promise<T> => {
    signal?.throwIfAborted()
    const socket = this.socket
    if (!socket || this.status.phase !== "connected") throw new Error("Gateway is not connected. Nothing was sent.")
    const verb = body === undefined ? "GET" : method
    if (!supportedOperation(verb, path)) throw new Error("This operation is not supported by the gateway.")
    if (this.pending.size >= MAX_PENDING) throw new Error("Too many pending gateway requests. Nothing was sent.")
    const id = ++this.sequence
    const text = JSON.stringify({ type: "request", id, method: verb, path, ...(body === undefined ? {} : { body }) })
    const size = frameSize(text)
    if (size > MAX_FRAME || socket.bufferedAmount + size > MAX_FRAME) throw new Error("Gateway message or send buffer limit exceeded. Nothing was sent.")
    return new Promise<T>((resolve, reject) => {
      const abort = () => {
        this.pending.delete(id)
        dispose()
        if (verb === "GET" && this.socket === socket && socket.bufferedAmount < MAX_FRAME) {
          try { socket.send(JSON.stringify({ type: "cancel-read", id })) } catch { /* Abort still only stops waiting locally. */ }
        }
        reject(verb === "GET" ? signal?.reason : new Error("Stopped waiting; gateway request outcome is unknown. Check workspace state before retrying."))
      }
      const dispose = () => signal?.removeEventListener("abort", abort)
      this.pending.set(id, { read: verb === "GET", resolve: (value) => resolve(value as T), reject, dispose })
      signal?.addEventListener("abort", abort, { once: true })
      try { socket.send(text) } catch { this.fail("Gateway connection interrupted.", true) }
    })
  }
}
