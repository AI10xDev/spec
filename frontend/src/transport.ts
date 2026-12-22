export type Api = <T>(path: string, body?: unknown, method?: string, signal?: AbortSignal) => Promise<T>

export function responseError(status: number, body: unknown): Error & { status: number } {
  const message = typeof body === "string" ? body : (body as { error?: unknown } | null)?.error
  return Object.assign(new Error(typeof message === "string" && message ? message : `HTTP ${status}`), { status })
}

export async function httpRequest<T>(token: string, path: string, body?: unknown, method = "POST", signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method: body === undefined ? "GET" : method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  })
  if (!response.ok) {
    const text = await response.text()
    let details: unknown
    try { details = JSON.parse(text) } catch { details = text }
    throw responseError(response.status, details)
  }
  return await response.json() as T
}
