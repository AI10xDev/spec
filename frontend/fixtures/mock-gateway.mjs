// @ts-nocheck — Bun-only, synthetic fixture; never included in an extension bundle.
import { frameSize, GATEWAY_PROTOCOL, MAX_FRAME, supportedOperation } from "../src/gateway-protocol.ts"

export const DEMO_TOKEN = "spec-synthetic-gateway-test"

export function startMockGateway({ tls, origin } = {}) {
  const document = { name: "demo.md", revision: "synthetic-1", content: "# Synthetic gateway workspace\n" }
  let revision = 1
  let builds = 0
  let interruptSave = false
  const run = () => ({ id: "synthetic-run", name: document.name, status: "completed", stage: "builder", output: "Mock only: no SSH or build was launched.", truncated: false, continuable: true, approvable: false })
  const sockets = new Set()
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, tls,
    fetch(request, server) {
      if (new URL(request.url).pathname !== "/spec" || (origin && request.headers.get("Origin") !== origin) || !request.headers.get("Sec-WebSocket-Protocol")?.split(",").map(value => value.trim()).includes(GATEWAY_PROTOCOL)) return new Response("Not found", { status: 404 })
      if (server.upgrade(request, { headers: { "Sec-WebSocket-Protocol": GATEWAY_PROTOCOL }, data: { ready: false } })) return
      return new Response("Upgrade required", { status: 426 })
    },
    websocket: {
      maxPayloadLength: MAX_FRAME,
      backpressureLimit: MAX_FRAME,
      closeOnBackpressureLimit: true,
      open(socket) { sockets.add(socket) },
      close(socket) { sockets.delete(socket) },
      message(socket, raw) {
        const send = message => socket.send(JSON.stringify(message))
        if (typeof raw !== "string" || frameSize(raw) > MAX_FRAME) { socket.close(1008); return }
        let frame
        try { frame = JSON.parse(raw) } catch { socket.close(1008); return }
        if (!socket.data.ready) {
          if (frame?.type !== "authenticate" || frame.token !== DEMO_TOKEN) { send({ type: "denied" }); socket.close(1008); return }
          socket.data.ready = true
          send({ type: "ready", workspace: "spec-synthetic-workspace" })
          return
        }
        if (!Number.isSafeInteger(frame?.id) || frame.id < 1) { socket.close(1008); return }
        if (frame.type === "ping") { send({ type: "pong", id: frame.id }); return }
        if (frame.type === "cancel-read") return // All fixture responses are synchronous.
        if (frame.type !== "request") { socket.close(1008); return }
        const reply = (status, body) => send({ type: "response", id: frame.id, status, body })
        if (typeof frame.method !== "string" || typeof frame.path !== "string" || !supportedOperation(frame.method, frame.path)) { reply(400, { error: "Unsupported operation" }); return }
        switch (`${frame.method} ${frame.path.split("?")[0]}`) {
          case "GET /config": reply(200, { completion: true, chat: true, execution: true, computeruse: false, realtime: false, azureRealtime: false }); break
          case "GET /files": reply(200, [{ name: document.name, bytes: new TextEncoder().encode(document.content).length, modified: Date.now() }]); break
          case "GET /files/demo.md": reply(200, document); break
          case "PUT /files/demo.md":
            if (frame.body?.revision !== document.revision || typeof frame.body?.content !== "string") { reply(409, { error: "Synthetic revision conflict" }); break }
            document.content = frame.body.content
            document.revision = `synthetic-${++revision}`
            if (interruptSave) { interruptSave = false; socket.close(1012); break }
            reply(200, document)
            break
          case "GET /repository": reply(200, { connected: false, dirty: false, directory: null, model: "" }); break
          case "GET /queued-builds": reply(200, []); break
          case "GET /runs": reply(200, { runs: builds ? [run()] : [], truncated: false }); break
          case "GET /files/demo.md/run":
          case "GET /files/demo.md/run/log": reply(200, builds ? run() : null); break
          case "POST /runs": builds++; reply(200, { id: run().id }); break
          case "GET /runs/synthetic-run": reply(200, run()); break
          case "POST /completions": reply(200, { suffix: " (synthetic suggestion)" }); break
          case "POST /chat": reply(200, { reply: "Synthetic gateway reply." }); break
          default: reply(501, { error: "Not implemented in the synthetic fixture" })
        }
      },
    },
  })
  return { server, disconnect: () => { for (const socket of sockets) socket.close(1012) }, interruptNextSave: () => { interruptSave = true }, builds: () => builds }
}
