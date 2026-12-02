import type { Output } from "./tabs"

type Api = <T>(path: string, body?: unknown, method?: string) => Promise<T>
export type StreamOutput = Output & { continuable: boolean; transport?: string }

// Each reconnect receives a full bounded authoritative snapshot, not an append.
// Sequence numbers are scoped to a socket; run IDs fence stale subscriptions.
export function streamRun(api: Api, id: string, performance: boolean, receive: (run: StreamOutput) => void, unavailable: () => void) {
  let closed = false
  let socket: WebSocket | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let delay = 500
  async function connect() {
    try {
      const { ticket } = await api<{ ticket: string }>("/events/ticket", { id, performance })
      if (closed) return
      const url = new URL("/api/events", location.href)
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:"
      const current = new WebSocket(url)
      socket = current
      let sequence = 0
      current.onopen = () => { if (!closed) current.send(JSON.stringify({ ticket })) }
      current.onmessage = (event) => {
        if (closed || current !== socket) return
        try {
          const message = JSON.parse(event.data)
          if (!Number.isSafeInteger(message.sequence) || message.sequence <= sequence) return
          sequence = message.sequence
          if (message.snapshot?.type === "unavailable") { unavailable(); return }
          const run = message.snapshot?.run
          if (message.snapshot?.type !== "snapshot" || run?.id !== id || typeof run.output !== "string" || typeof run.recoverable !== "boolean" || typeof run.name !== "string" || typeof run.status !== "string") throw new Error("Invalid event")
          delay = 500
          receive({ ...run, transport: message.snapshot.transport })
        } catch { unavailable(); current.close() }
      }
      current.onclose = () => {
        if (!closed && current === socket) { unavailable(); retry() }
      }
      current.onerror = () => current.close()
    } catch { if (!closed) { unavailable(); retry() } }
  }
  function retry() { timer = setTimeout(() => void connect(), delay); delay = Math.min(delay * 2, 10000) }
  void connect()
  return () => { closed = true; clearTimeout(timer); socket?.close() }
}
