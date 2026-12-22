import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { fileURLToPath } from "node:url"
import { GatewayClient } from "../../frontend/src/gateway-client"
import { GATEWAY_PROTOCOL, MAX_FRAME, MAX_PENDING, supportedOperation } from "../../frontend/src/gateway-protocol"
import { callBackend } from "../src/backend"
import { type GatewayConfig, loadConfig } from "../src/config"
import { route } from "../src/routes"
import { startGateway } from "../src/server"

const pem = Bun.spawnSync(["python3", fileURLToPath(new URL("test-tls.py", import.meta.url))])
if (pem.exitCode !== 0) throw new Error("Test TLS generation requires Python 3 and cryptography.")
const { cert, key } = JSON.parse(pem.stdout.toString())
const origin = `chrome-extension://${"a".repeat(32)}`
const token = "synthetic_gateway_token_for_tests"
const backendToken = "b".repeat(64)
const name = "Test #é.md"
const file = `/files/${encodeURIComponent(name)}`
const runId = "00000000-0000-4000-8000-000000000001"
const run = `/runs/${runId}`
const revision = (content: string) => createHash("sha256").update(content).digest("hex")

const json = (res: ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body))
}

async function until<T>(read: () => T | undefined | false): Promise<T> {
  const deadline = performance.now() + 3000
  while (performance.now() < deadline) {
    const value = read()
    if (value !== undefined && value !== false) return value
    await Bun.sleep(5)
  }
  throw new Error("Timed out waiting for test condition")
}

function dial(url: string, options: { origin?: string | null; protocol?: string } = {}) {
  return new WebSocket(url, {
    protocols: [options.protocol ?? GATEWAY_PROTOCOL],
    headers: options.origin === null ? {} : { Origin: options.origin ?? origin },
    tls: { ca: cert },
  })
}

function wire(url: string, options?: Parameters<typeof dial>[1]) {
  const socket = dial(url, options)
  const messages: any[] = []
  const opened = new Promise<void>(resolve => socket.addEventListener("open", () => resolve(), { once: true }))
  const closed = new Promise<CloseEvent>(resolve => socket.addEventListener("close", resolve, { once: true }))
  socket.addEventListener("message", ({ data }) => messages.push(JSON.parse(data)))
  return {
    socket, opened, closed, messages,
    send: (message: object) => socket.send(JSON.stringify(message)),
    next: () => until(() => messages.shift()),
  }
}

describe("WSG routes and config", () => {
  test("allowlisted routes match the client; aliases and unrelated APIs are denied", () => {
    for (const [method, path] of [
      ["GET", "/config"], ["GET", "/repository"], ["GET", "/files"], ["GET", file], ["PUT", file],
      ["GET", `${file}/run`], ["GET", `${file}/run/log`], ["GET", `${file}/retained-runs`],
      ["GET", `${file}/retained-runs/${runId}/log`], ["GET", "/runs"], ["POST", "/runs"], ["GET", run],
      ["GET", "/queued-builds"], ["POST", `${run}/queued-build`], ["DELETE", `${run}/queued-build`],
      ["POST", `${run}/cancel`], ["POST", `${run}/continue`], ["POST", `${run}/handoff/pause`],
      ["POST", `${run}/approve`], ["POST", "/chat"], ["POST", "/completions"],
    ]) {
      expect(route(method, path)?.path).toBe(`/api${path}`)
      expect(supportedOperation(method, path)).toBe(true)
    }
    for (const path of ["//files", "/files/.", "/files/%2E%2e", "/files/%2f", "/files/%5c", "/files/%C2%80", "/files/%00", "/files/%", "/files/abc?", "/files/abc#", "/settings", "http://localhost/files", "/files//run", "/%66iles", `${run}/bad`]) {
      expect(route("GET", path)).toBeUndefined()
    }
    expect(route("POST", "/repository/save")).toBeUndefined()
    expect(route("POST", "/computeruse/run")).toBeUndefined()
  })

  test("configuration is opt-in, exact-origin, TLS-only and uses separate tokens", () => {
    const env = {
      WSG_ORIGIN: origin, WSG_TOKEN: token, WSG_BACKEND_TOKEN: backendToken,
      WSG_WORKSPACE_ID: "test-workspace", WSG_TLS_CERT: "test.crt", WSG_TLS_KEY: "test.key",
    }
    expect(loadConfig(env)).toMatchObject({ port: 4790, backendPort: 4780, sessionMs: 1_800_000, path: "/spec" })
    for (const override of [{ WSG_ORIGIN: "*" }, { WSG_ORIGIN: `${origin}/` }, { WSG_TOKEN: backendToken },
      { WSG_TLS_KEY: "" }, { WSG_BACKEND_PORT: "4790" }, { WSG_PORT: "0" }, { WSG_PATH: "//example.org" },
      { WSG_WORKSPACE_ID: " workspace" }, { WSG_SESSION_SECONDS: "0" }]) {
      expect(() => loadConfig({ ...env, ...override })).toThrow()
    }
  })
})

describe("WSG over TLS with an isolated HTTP backend fixture", () => {
  let config: GatewayConfig
  let backend: ReturnType<typeof createServer>
  let gateway: Awaited<ReturnType<typeof startGateway>> | undefined
  let address: string
  let calls: string[]
  let chatFlags: boolean[]
  let writes: number
  let builds: number
  let intercept: ((req: IncomingMessage, res: ServerResponse) => boolean) | undefined

  beforeEach(async () => {
    calls = []
    chatFlags = []
    writes = builds = 0
    intercept = undefined
    let document = { name, content: "# Synthetic spec\n", revision: revision("# Synthetic spec\n") }
    backend = createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${backendToken}`) { json(res, {}, 401); return }
      const operation = `${req.method} ${req.url}`
      calls.push(operation)
      if (intercept?.(req, res)) return
      switch (operation) {
        case "GET /api/files": json(res, [{ name, modified: 0, bytes: Buffer.byteLength(document.content) }]); break
        case "GET /api/config": json(res, { execution: true, chat: true, completion: true, computeruse: true, realtime: true }); break
        case `GET /api${file}`: json(res, document); break
        case `PUT /api${file}`: {
          writes++
          const { revision: old, content } = await new Response(req).json()
          if (old !== document.revision) { json(res, { error: "File changed on disk." }, 409); break }
          document = { name, content, revision: revision(content) }
          json(res, document)
          break
        }
        case "POST /api/runs": builds++; json(res, { id: runId }, 202); break
        case "GET /api/runs": json(res, [{ id: runId, name, status: "running" }]); break
        case `GET /api${run}`: json(res, { id: runId, status: "running" }); break
        case "GET /api/queued-builds": json(res, [{ parent_id: runId, status: "waiting" }]); break
        case `POST /api${run}/approve`: json(res, { error: "A current Builder report is required." }, 409); break
        case "POST /api/chat": {
          const { unsaved } = await new Response(req).json()
          if (typeof unsaved !== "boolean") { json(res, { error: "Expected a boolean unsaved flag." }, 422); break }
          chatFlags.push(unsaved)
          json(res, { answer: "Synthetic answer", contextTruncated: false })
          break
        }
        case "POST /api/completions": json(res, { suffix: " synthetic" }); break
        default: json(res, { error: "No fixture route" }, 404)
      }
    })
    await new Promise<void>(resolve => backend.listen(0, "127.0.0.1", resolve))
    const bound = backend.address() as { port: number }
    config = {
      port: 0, backendPort: bound.port, backendToken, path: "/spec", origin, gatewayToken: token,
      workspace: "synthetic-workspace", sessionMs: 60_000, tls: { cert, key },
    }
  })

  afterEach(async () => {
    await gateway?.stop()
    gateway = undefined
    backend.closeAllConnections()
    if (backend.listening) backend.close()
  })

  async function start() {
    gateway = await startGateway(config)
    address = `wss://127.0.0.1:${gateway.port}${config.path}`
  }

  async function login() {
    const peer = wire(address)
    await peer.opened
    expect(peer.socket.protocol).toBe(GATEWAY_PROTOCOL)
    peer.send({ type: "authenticate", token })
    expect(await peer.next()).toEqual({ type: "ready", workspace: config.workspace })
    return peer
  }

  test("existing GatewayClient opens an authenticated WSS workspace and relays API results", async () => {
    await start()
    const client = new GatewayClient(address, url => dial(url))
    try {
      client.authenticate(token)
      await until(() => client.snapshot().phase === "connected")
      expect(await client.request("/config")).toMatchObject({ execution: true, computeruse: false, repositorySave: false })
      expect(await client.request("/files")).toEqual([expect.objectContaining({ name })])
      const doc = await client.request<{ content: string; revision: string }>(file)
      const saved = await client.request<typeof doc>(file, { content: "updated", revision: doc.revision }, "PUT")
      expect(saved.revision).toBe(revision("updated"))
      await expect(client.request(file, { content: "stale", revision: doc.revision }, "PUT")).rejects.toMatchObject({ status: 409, message: "File changed on disk." })
      expect(await client.request(file)).toMatchObject({ content: "updated" })
      expect(await client.request("/runs", { name, revision: saved.revision })).toEqual({ id: runId })
      expect(await client.request("/runs")).toEqual([expect.objectContaining({ id: runId })])
      expect(await client.request(run)).toMatchObject({ status: "running" })
      expect(await client.request("/queued-builds")).toEqual([expect.objectContaining({ parent_id: runId })])
      await expect(client.request(`${run}/approve`, {})).rejects.toMatchObject({ status: 409, message: "A current Builder report is required." })
      const chat = { name, spec: "Test", output: null, messages: [{ role: "user", content: "Test?" }] }
      for (const unsaved of [false, true]) {
        expect(await client.request("/chat", { ...chat, unsaved })).toMatchObject({ answer: "Synthetic answer", contextTruncated: false })
      }
      for (const invalid of [chat, { ...chat, unsaved: "false" }]) {
        await expect(client.request("/chat", invalid)).rejects.toMatchObject({ status: 400, message: "Invalid gateway request body." })
      }
      expect(calls.filter(call => call === "POST /api/chat")).toHaveLength(2)
      expect(chatFlags).toEqual([false, true])
      expect(await client.request("/completions", { prefix: "Test" })).toEqual({ suffix: " synthetic" })
      client.checkHealth()
      expect(await client.request("/files")).toEqual([expect.objectContaining({ name })])
    } finally { client.disconnect() }
    expect(builds).toBe(1)
    expect(calls.some(call => call.endsWith("/cancel"))).toBe(false)
  })

  test("rejects unsafe upgrades, unauthorized requests, and wrong backend credentials", async () => {
    await expect(startGateway({ ...config, backendToken: "c".repeat(64) })).rejects.toThrow("readiness")
    await start()
    for (const [url, options] of [
      [address, { origin: null }], [address, { origin: "https://example.test" }],
      [address, { protocol: "other" }], [`${address}?a=b`, {}], [`${address}/other`, {}],
    ] as const) {
      const peer = wire(url, options)
      let opened = false
      void peer.opened.then(() => { opened = true; peer.socket.close() })
      await peer.closed
      expect(opened).toBe(false)
    }
    const untrusted = new WebSocket(address, { protocols: [GATEWAY_PROTOCOL], headers: { Origin: origin } })
    let opened = false
    untrusted.addEventListener("open", () => { opened = true; untrusted.close() })
    await new Promise<void>(resolve => untrusted.addEventListener("close", () => resolve(), { once: true }))
    expect(opened).toBe(false)
    const before = calls.length
    for (const frame of [{ type: "request", method: "GET", path: "/files", id: 1 }, { type: "authenticate", token: backendToken }]) {
      const peer = wire(address)
      await peer.opened
      peer.send(frame)
      expect(await peer.next()).toEqual({ type: "denied" })
      await peer.closed
    }
    expect(calls).toHaveLength(before)
  })

  test("scopes dispatch to allowed routes and schemas; never follows upstream redirects", async () => {
    await start()
    const peer = await login()
    const before = calls.length
    for (const [id, method, path, body, status] of [
      [1, "POST", "/repository/save", {}, 403], [2, "GET", "/settings", undefined, 403],
      [3, "GET", "/files/%2F", undefined, 403], [4, "GET", "/files?path=x", undefined, 403],
      [5, "PUT", file, { content: "misses revision" }, 400], [6, "GET", "/files", {}, 400],
      [7, "POST", `${run}/approve`, { bypass: true }, 400], [8, "POST", "/runs", { name, revision: revision("x"), host: "example.test" }, 400],
    ] as const) {
      peer.send({ type: "request", id, method, path, body })
      expect(await peer.next()).toMatchObject({ type: "response", id, status })
    }
    expect(calls).toHaveLength(before)
    intercept = (req, res) => {
      if (req.url !== "/api/config") return false
      res.writeHead(307, { Location: "/api/settings" }).end()
      return true
    }
    peer.send({ type: "request", id: 9, method: "GET", path: "/config" })
    expect(await peer.next()).toMatchObject({ id: 9, status: 307 })
    expect(calls.slice(before)).toEqual(["GET /api/config"])
  })

  test("enforces pending and frame limits; cancels reads without using a job cancel route", async () => {
    await start()
    const peer = await login()
    const held: ServerResponse[] = []
    let cancelled = 0
    intercept = (req, res) => {
      if (req.url !== `/api${run}`) return false
      held.push(res)
      req.socket.on("close", () => { if (!res.writableEnded) cancelled++ })
      return true
    }
    for (let id = 1; id <= MAX_PENDING + 1; id++) peer.send({ type: "request", id, method: "GET", path: run })
    expect(await peer.next()).toMatchObject({ status: 429, id: MAX_PENDING + 1 })
    await until(() => held.length === MAX_PENDING)
    peer.send({ type: "cancel-read", id: 1 })
    await until(() => cancelled === 1)
    for (const res of held) if (!res.destroyed) json(res, { status: "running" })
    const received = new Set<number>()
    for (let i = 1; i < MAX_PENDING; i++) received.add((await peer.next()).id)
    expect(received.size).toBe(MAX_PENDING - 1)
    expect(received.has(1)).toBe(false)
    peer.send({ type: "ping", id: MAX_PENDING + 2 })
    expect(await peer.next()).toEqual({ type: "pong", id: MAX_PENDING + 2 })
    peer.socket.send("x".repeat(MAX_FRAME + 1))
    await peer.closed
    expect(calls.some(call => call.endsWith("/cancel"))).toBe(false)
    const binary = await login()
    binary.socket.send(new Uint8Array([1]))
    expect((await binary.closed).code).toBe(1003)
  }, 8000)

  test("bounding an upstream stream and deadline does not require the backend to cooperate", async () => {
    await start()
    const peer = await login()
    intercept = (req, res) => {
      if (req.url !== `/api${run}`) return false
      res.writeHead(200, { "Content-Type": "application/json" })
      res.write("x".repeat(2 * 1024 * 1024 + 1))
      return true
    }
    peer.send({ type: "request", id: 1, method: "GET", path: run })
    expect(await peer.next()).toMatchObject({ id: 1, status: 502 })
    intercept = () => true
    await expect(callBackend(config, "GET", "/api/files", undefined, 1024, AbortSignal.timeout(50))).rejects.toThrow()
  })

  test("large reads share an instance byte budget across connections", async () => {
    await start()
    const one = await login()
    const two = await login()
    const pending: ServerResponse[] = []
    intercept = (req, res) => {
      if (req.url !== `/api${file}`) return false
      pending.push(res)
      return true
    }
    for (let id = 1; id <= 5; id++) one.send({ type: "request", id, method: "GET", path: file })
    await until(() => pending.length === 5)
    two.send({ type: "request", id: 1, method: "GET", path: file })
    expect(await two.next()).toMatchObject({ id: 1, status: 429, body: { error: expect.stringContaining("byte budget") } })
    expect(pending).toHaveLength(5)
    for (const res of pending) json(res, { name })
    for (let i = 0; i < 5; i++) expect(await one.next()).toMatchObject({ status: 200 })
    two.send({ type: "request", id: 2, method: "GET", path: file })
    await until(() => pending.length === 6)
    json(pending[5], { name })
    expect(await two.next()).toMatchObject({ id: 2, status: 200 })
  })

  test("connection loss leaves a dispatched mutation in progress and recovery never replays it", async () => {
    await start()
    let held: ServerResponse | undefined
    let backendDisconnected = false
    intercept = (req, res) => {
      if (req.method !== "POST" || req.url !== "/api/runs") return false
      builds++
      req.resume()
      req.socket.on("close", () => { if (!res.writableEnded) backendDisconnected = true })
      held = res
      return true
    }
    let socket: WebSocket | undefined
    const client = new GatewayClient(address, url => (socket = dial(url)))
    try {
      client.authenticate(token)
      await until(() => client.snapshot().phase === "connected")
      const interrupted = client.request("/runs", { name, revision: revision("spec") }).catch(error => error)
      const pending = await until(() => held)
      socket!.close(1012)
      expect((await interrupted).message).toContain("outcome is unknown")
      await until(() => client.snapshot().phase === "connected")
      expect(backendDisconnected).toBe(false)
      json(pending, { id: runId }, 202)
      expect(await client.request(run)).toMatchObject({ status: "running" })
      expect(builds).toBe(1)
      expect(calls.some(call => call.endsWith("/cancel"))).toBe(false)
    } finally {
      client.disconnect()
      held?.end()
    }
  })

  test("expiry terminates the association; reconnects bind to the same opaque ID", async () => {
    config.sessionMs = 200
    await start()
    const one = await login()
    expect(await one.next()).toEqual({ type: "expired" })
    await one.closed
    const two = await login()
    two.socket.close()
    await two.closed
    await gateway?.stop()
    const stopped = wire(address)
    let reopened = false
    void stopped.opened.then(() => { reopened = true; stopped.socket.close() })
    await stopped.closed
    expect(reopened).toBe(false)
  })
})
