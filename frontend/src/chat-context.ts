import type { Output } from "./tabs"

export type ChatApi = <T>(path: string, body?: unknown, method?: string, signal?: AbortSignal) => Promise<T>
export type SessionContext = { kind: "run"; output: Output } | { kind: "none" | "unavailable"; output: null }
export const unavailableOutput = "Session output unavailable — answering from this file only."
export function conversationKey(session: SessionContext): string {
  return session.kind === "run" ? `run:${session.output.id}` : session.kind
}

// Session output is optional, but authentication is not. Never reuse stale logs.
// The deadline aborts the underlying fetch, not just the UI's wait for it.
export async function sessionContext(api: ChatApi, path: string, signal: AbortSignal, timeout = 3000): Promise<SessionContext> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal.throwIfAborted()
  signal.addEventListener("abort", abort, { once: true })
  const timer = setTimeout(abort, timeout)
  try {
    const output = await api<Output | null>(path, undefined, "GET", controller.signal)
    signal.throwIfAborted()
    if (controller.signal.aborted || output?.transportUnavailable || output?.status.startsWith("unavailable")) return { kind: "unavailable", output: null }
    return output ? { kind: "run", output } : { kind: "none", output: null }
  } catch (error) {
    signal.throwIfAborted()
    const status = (error as { status?: number } | null)?.status
    if (status === 401 || status === 403) throw error
    return { kind: "unavailable", output: null }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", abort)
  }
}
