import { createHash, timingSafeEqual } from "node:crypto"
import { GATEWAY_PROTOCOL, MAX_FRAME, MAX_PENDING } from "../../frontend/src/gateway-protocol"
import { callBackend, LOOPBACK } from "./backend"
import { type GatewayConfig, loadConfig } from "./config"
import { only, record, route } from "./routes"

const AUTH_MS = 5000
const MAX_SOCKETS = 16
const MAX_UPSTREAM = 32
const MAX_UPSTREAM_BYTES = 64 * 1024 * 1024
const hash = (value: string) => createHash("sha256").update(value).digest()

type Work = { read: boolean; cancelled: boolean; controller: AbortController }
type Session = {
  phase: "auth" | "ready" | "closed"
  until: number
  timer?: ReturnType<typeof setTimeout>
  pending: Map<number, Work>
  blocked: boolean
}

export async function startGateway(input: GatewayConfig) {
  const config = { ...input }
  // Do not advertise a workspace if the configured API is not accepting its token.
  try {
    const probe = await callBackend(config, "GET", "/api/files", undefined, 4 * 1024 * 1024, AbortSignal.timeout(AUTH_MS))
    if (probe.status !== 200 || !Array.isArray(probe.body)) throw new Error()
  } catch { throw new Error("Rust backend readiness check failed (check port, availability and backend token).") }

  const tokenHash = hash(config.gatewayToken)
  const sessions = new Set<Session>()
  const sockets = new Set<Bun.ServerWebSocket<Session>>()
  const tasks = new Set<Promise<void>>()
  let reservedBytes = 0
  let stopping = false
  type Socket = Bun.ServerWebSocket<Session>

  function cleanup(session: Session) {
    session.phase = "closed"
    clearTimeout(session.timer)
    for (const work of session.pending.values()) if (work.read) work.controller.abort()
  }

  function close(socket: Socket, code: number) {
    cleanup(socket.data)
    socket.close(code)
  }

  function send(socket: Socket, frame: Record<string, unknown>) {
    const session = socket.data
    if (session.phase === "closed") return
    if (session.blocked) { close(socket, 1013); return }
    let text = JSON.stringify(frame)
    if (Buffer.byteLength(text) > MAX_FRAME) {
      text = JSON.stringify({ type: "response", id: frame.id, status: 502, body: { error: "Backend response exceeds gateway limit." } })
    }
    const sent = socket.send(text, false)
    if (sent === -1) session.blocked = true
    else if (sent === 0) close(socket, 1013)
  }

  function expire(socket: Socket) {
    send(socket, { type: socket.data.phase === "auth" ? "denied" : "expired" })
    close(socket, 1008)
  }

  function deadline(socket: Socket, ms: number) {
    clearTimeout(socket.data.timer)
    socket.data.until = performance.now() + ms
    socket.data.timer = setTimeout(() => expire(socket), ms)
  }

  const server = Bun.serve<Session>({
    hostname: LOOPBACK, port: config.port, tls: config.tls, idleTimeout: 10,
    fetch(request, server) {
      // Compare the request target as received, including absence of query.
      if (stopping || request.method !== "GET" || new URL(config.path, request.url).href !== request.url ||
        request.headers.get("Origin") !== config.origin ||
        !request.headers.get("Sec-WebSocket-Protocol")?.split(",").some(value => value.trim() === GATEWAY_PROTOCOL)) {
        return new Response("Gateway upgrade rejected", { status: 403 })
      }
      if (sessions.size >= MAX_SOCKETS) return new Response("Gateway busy", { status: 503 })
      const data: Session = { phase: "auth", until: 0, pending: new Map(), blocked: false }
      sessions.add(data)
      if (server.upgrade(request, { data, headers: { "Sec-WebSocket-Protocol": GATEWAY_PROTOCOL } })) return
      sessions.delete(data)
      return new Response("WebSocket upgrade required", { status: 426 })
    },
    websocket: {
      maxPayloadLength: MAX_FRAME,
      backpressureLimit: MAX_FRAME,
      closeOnBackpressureLimit: true,
      perMessageDeflate: false,
      idleTimeout: 60,
      open(socket) {
        sockets.add(socket)
        if (stopping) close(socket, 1001)
        else deadline(socket, AUTH_MS)
      },
      drain(socket) { socket.data.blocked = false },
      close(socket) {
        cleanup(socket.data)
        sockets.delete(socket)
        sessions.delete(socket.data)
      },
      message(socket, raw) {
        const session = socket.data
        if (stopping || session.phase === "closed") return
        if (performance.now() >= session.until) { expire(socket); return }
        if (typeof raw !== "string") { close(socket, 1003); return }
        if (Buffer.byteLength(raw) > (session.phase === "auth" ? 8192 : MAX_FRAME)) { close(socket, 1009); return }
        let frame: unknown
        try { frame = JSON.parse(raw) } catch { close(socket, 1008); return }
        if (session.phase === "auth") {
          if (!record(frame) || !only(frame, "type", "token") || frame.type !== "authenticate" ||
            typeof frame.token !== "string" || !timingSafeEqual(hash(frame.token), tokenHash)) {
            expire(socket)
            return
          }
          session.phase = "ready"
          deadline(socket, config.sessionMs)
          send(socket, { type: "ready", workspace: config.workspace })
          return
        }
        if (!record(frame) || typeof frame.id !== "number" || !Number.isSafeInteger(frame.id) || frame.id <= 0) {
          close(socket, 1008); return
        }
        const id = frame.id
        if (frame.type === "cancel-read" && only(frame, "type", "id")) {
          const work = session.pending.get(id)
          if (work?.read) { work.cancelled = true; work.controller.abort() }
          return
        }
        if (session.pending.has(id)) { close(socket, 1008); return }
        if (frame.type === "ping" && only(frame, "type", "id")) { send(socket, { type: "pong", id }); return }
        if (frame.type !== "request" || !only(frame, "type", "id", "method", "path", "body") ||
          typeof frame.method !== "string" || typeof frame.path !== "string") { close(socket, 1008); return }

        const reply = (status: number, body: unknown) => send(socket, { type: "response", id, status, body })
        const error = (status: number, message: string) => reply(status, { error: message })
        const operation = route(frame.method, frame.path)
        if (!operation) { error(403, "Operation not allowed by this gateway."); return }
        if (session.pending.size >= MAX_PENDING || tasks.size >= MAX_UPSTREAM) {
          error(429, "Too many pending gateway requests. Nothing was sent."); return
        }
        let body: string | undefined
        if (operation.schema) {
          if (!record(frame.body) || !operation.schema(frame.body)) { error(400, "Invalid gateway request body."); return }
          body = JSON.stringify(frame.body)
          if (Buffer.byteLength(body) > (operation.request ?? 0)) { error(413, "Gateway request body exceeds route limit."); return }
        } else if (Object.hasOwn(frame, "body")) { error(400, "Reads do not accept a request body."); return }
        const reservation = operation.response + (body === undefined ? 0 : Buffer.byteLength(body))
        if (reservedBytes + reservation > MAX_UPSTREAM_BYTES) { error(429, "Gateway byte budget exhausted. Nothing was sent."); return }

        const work: Work = { read: frame.method === "GET", cancelled: false, controller: new AbortController() }
        const timeout = AbortSignal.timeout(operation.timeout)
        session.pending.set(id, work)
        reservedBytes += reservation
        const task = callBackend(config, frame.method, operation.path, body, operation.response,
          AbortSignal.any([work.controller.signal, timeout])).then(result => {
          if (session.phase !== "ready" || work.cancelled) return
          if (performance.now() >= session.until) { expire(socket); return }
          let value = result.body
          if (result.status >= 300) {
            const message = record(value) ? value.error : undefined
            value = {
              error: result.status >= 400 && result.status < 500 && typeof message === "string" &&
                message.length <= 4096 && !message.includes(config.backendToken) && !message.includes(config.gatewayToken)
                ? message : `Spec backend returned HTTP ${result.status}.${work.read ? "" : " Check workspace state before retrying."}`,
            }
          } else if (operation.path === "/api/config" && record(value)) {
            // These optional surfaces are not reachable through this gateway.
            value = { ...value, computeruse: false, realtime: false, azureRealtime: false, repositorySave: false }
          }
          reply(result.status, value)
        }).catch(() => {
          if (session.phase !== "ready" || work.cancelled) return
          if (performance.now() >= session.until) { expire(socket); return }
          error(timeout.aborted ? 504 : 502,
            `Spec backend ${timeout.aborted ? "timed out" : "response unavailable"}.${work.read ? "" : " Outcome unknown; check workspace state before retrying."}`)
        }).finally(() => {
          reservedBytes -= reservation
          tasks.delete(task)
          session.pending.delete(id)
        })
        tasks.add(task)
      },
    },
  })

  let shutdown: Promise<void> | undefined
  return {
    port: server.port,
    stop() {
      return shutdown ??= (async () => {
        stopping = true
        for (const socket of sockets) close(socket, 1001)
        const handshakeDeadline = performance.now() + 500
        while (server.pendingWebSockets && performance.now() < handshakeDeadline) await Bun.sleep(10)
        for (const socket of sockets) socket.terminate()
        await Promise.allSettled(tasks)
        // Bun 1.3.14 removes the listener immediately; its stop promise can remain
        // pending after an upgraded TLS socket has closed. Own work is drained above.
        void server.stop(true)
      })()
    },
  }
}

if (import.meta.main) {
  try {
    const config = loadConfig(process.env)
    const gateway = await startGateway(config)
    console.log(`Spec gateway listening on wss://${LOOPBACK}:${gateway.port}${config.path}`)
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => {
      void gateway.stop().catch(() => { console.error("Gateway shutdown failed."); process.exitCode = 1 })
    })
  } catch (error) {
    // Only configuration/readiness errors constructed here are safe to print.
    const message = error instanceof Error && /^(?:Set WSG_|Invalid WSG_|Gateway and backend ports|WSG_(?:ORIGIN|TOKEN|BACKEND_TOKEN) must|Use separate|Rust backend readiness)/.test(error.message)
      ? error.message : "Could not start gateway. Check its TLS files and listen port."
    console.error(message)
    process.exitCode = 1
  }
}
