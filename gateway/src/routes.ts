const KiB = 1024
const MiB = 1024 * KiB
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const revision = /^[a-fA-F0-9]{64}$/
const controls = /[\u0000-\u001f\u007f-\u009f]/u
const bytes = (text: string) => Buffer.byteLength(text)

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function only(value: Record<string, unknown>, ...keys: string[]) {
  return Object.keys(value).every(key => keys.includes(key))
}

function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && bytes(value) <= max && value.isWellFormed()
}

function filename(value: unknown): value is string {
  return text(value, 180) && !!value && !value.startsWith(".") && value.trim() === value &&
    !controls.test(value) && !/[/\\:]/.test(value)
}

function readName(segment: string) {
  try {
    const name = decodeURIComponent(segment)
    if (filename(name)) return encodeURIComponent(name)
  } catch { /* Invalid encoding. */ }
  return undefined
}

type Body = Record<string, unknown>
type Schema = (body: Body) => boolean
const empty: Schema = body => only(body)
const build: Schema = body => only(body, "name", "revision", "handoff_mode") && filename(body.name) &&
  typeof body.revision === "string" && revision.test(body.revision) &&
  (body.handoff_mode === undefined || body.handoff_mode === "manual" || body.handoff_mode === "adaptive")
const save: Schema = body => only(body, "content", "revision") && text(body.content, 2 * MiB) &&
  !body.content.includes("\0") && (body.revision === null ||
    typeof body.revision === "string" && revision.test(body.revision))
const continuation: Schema = body => only(body, "message") && (body.message === undefined ||
  text(body.message, 16 * KiB) && !!body.message.trim() && !body.message.includes("\0"))
const complete: Schema = body => only(body, "prefix") && text(body.prefix, 16 * KiB) &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(body.prefix)
const label = (value: unknown, max: number) => text(value, max) && !!value.trim() && !controls.test(value)
const chat: Schema = body => only(body, "name", "spec", "unsaved", "output", "messages") && filename(body.name) &&
  text(body.spec, 2 * MiB) && typeof body.unsaved === "boolean" && (body.output === null || record(body.output) &&
    only(body.output, "id", "status", "output", "truncated") && label(body.output.id, 128) &&
    label(body.output.status, 256) && text(body.output.output, 256 * KiB) && typeof body.output.truncated === "boolean") &&
  Array.isArray(body.messages) && body.messages.length <= 9 && body.messages.length % 2 === 1 &&
  body.messages.every((message, i, messages) => record(message) && only(message, "role", "content") &&
    message.role === (i % 2 === 0 ? "user" : "assistant") &&
    text(message.content, (i === messages.length - 1 ? 8 : 16) * KiB) && !!message.content.trim())

type Limits = { response: number; timeout: number; schema?: Schema; request?: number }
const list = { response: 4 * MiB, timeout: 15_000 }
const read = { response: 2 * MiB, timeout: 15_000 }
const file = { response: 12 * MiB + KiB, timeout: 15_000 }
const lifecycle = { response: 2 * MiB, timeout: 90_000, request: 128 * KiB }

// Construct the path from literal route segments and validated parameters. Never
// resolve a client-supplied URL. None of these operations takes a query string.
export function route(method: string, target: string): (Limits & { path: string }) | undefined {
  if (target.length > 4096 || /[?#\\\x00-\x20\x7f]/.test(target) || !target.startsWith("/")) return
  const parts = target.slice(1).split("/")
  const [base, param, op, sub, suffix] = parts
  const at = (path: string, limits: Limits) => ({ path: `/api${path}`, ...limits })
  if (parts.length === 1) {
    if (method === "GET" && ["config", "files", "runs", "queued-builds", "repository"].includes(base)) return at(target, list)
    if (method === "POST" && base === "runs") return at(target, { ...lifecycle, schema: build })
    if (method === "POST" && base === "chat") return at(target, { ...lifecycle, request: (2 * MiB + (256 + 8 * 16 + 8) * KiB) * 6 + 8192, schema: chat })
    if (method === "POST" && base === "completions") return at(target, { ...lifecycle, timeout: 15_000, schema: complete })
  }
  if (base === "files" && param) {
    const name = readName(param)
    if (!name) return
    const path = `/files/${name}`
    if (parts.length === 2 && method === "GET") return at(path, file)
    if (parts.length === 2 && method === "PUT") return at(path, { ...file, request: file.response, schema: save })
    if (method === "GET" && (parts.length === 3 && (op === "run" || op === "retained-runs") ||
      parts.length === 4 && op === "run" && sub === "log" ||
      parts.length === 5 && op === "retained-runs" && uuid.test(sub) && suffix === "log")) {
      return at(`${path}/${parts.slice(2).join("/")}`, read)
    }
  }
  if (base === "runs" && param && uuid.test(param)) {
    if (parts.length === 2 && method === "GET") return at(target, read)
    if (parts.length === 3 && op === "queued-build" && method === "DELETE") return at(target, { ...lifecycle, schema: empty })
    if (method === "POST") {
      if (parts.length === 3 && op === "queued-build") return at(target, { ...lifecycle, schema: build })
      if (parts.length === 3 && op === "continue") return at(target, { ...lifecycle, schema: continuation })
      if (parts.length === 3 && (op === "cancel" || op === "approve") ||
        parts.length === 4 && op === "handoff" && sub === "pause") return at(target, { ...lifecycle, schema: empty })
    }
  }
}
