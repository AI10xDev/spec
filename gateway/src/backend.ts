import { request } from "node:http"

const decoder = new TextDecoder("utf-8", { fatal: true })
export const LOOPBACK = "127.0.0.1"

export type Backend = { backendPort: number; backendToken: string }

// Direct loopback HTTP (no proxies, redirects, retries, or client headers).
// Both the declared and actual response length are bounded.
export function callBackend(
  backend: Backend, method: string, path: string, body: string | undefined,
  responseLimit: number, signal: AbortSignal,
): Promise<{ status: number; body: unknown }> {
  let removeAbort = () => {}
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    signal.throwIfAborted()
    const req = request({
      hostname: LOOPBACK, port: backend.backendPort, method, path, signal, agent: false,
      headers: {
        Authorization: `Bearer ${backend.backendToken}`,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }),
      },
    }, res => {
      const chunks: Buffer[] = []
      let bytes = 0
      const fail = () => {
        reject(new Error("Invalid upstream response"))
        req.destroy()
        res.destroy()
      }
      res.on("error", reject)
      res.on("close", () => { if (!res.complete) reject(new Error("Upstream response interrupted")) })
      if (Number(res.headers["content-length"]) > responseLimit) { fail(); return }
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > responseLimit) { fail(); return }
        chunks.push(chunk)
      })
      res.on("end", () => {
        const status = res.statusCode ?? 0
        if (status < 200 || status > 599 || (!bytes && status < 300 && status !== 204 && status !== 205)) { fail(); return }
        let value: unknown = null
        if (bytes) {
          try { value = JSON.parse(decoder.decode(Buffer.concat(chunks, bytes))) }
          catch { if (status < 300) { fail(); return } }
        }
        resolve({ status, body: value })
      })
    })
    req.on("error", reject)
    // Bun can close the connection on AbortSignal without emitting an HTTP error
    // (for example, when the peer hasn't sent any headers yet).
    const abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    removeAbort = () => signal.removeEventListener("abort", abort)
    req.end(body)
  }).finally(() => removeAbort())
}
