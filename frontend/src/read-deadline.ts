// Read-only requests can stall across browser sleep or a half-open connection.
// Allow the backend's sequential SSH recovery probes (15s each) to finish, but
// never wait forever. Do not apply this deadline/retry policy to mutations.
export const READ_TIMEOUT_MS = 60_000

export async function readWithDeadline<T>(read: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal): Promise<T> {
  const controller = new AbortController()
  const abort = () => controller.abort(parent?.reason)
  if (parent?.aborted) abort()
  else parent?.addEventListener("abort", abort, { once: true })
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, READ_TIMEOUT_MS)
  try {
    return await read(controller.signal)
  } catch (error) {
    if (timedOut && !parent?.aborted) throw new Error("Server read timed out after 60 seconds. Check the connection; remote work has not been cancelled.")
    throw error
  } finally {
    clearTimeout(timer)
    parent?.removeEventListener("abort", abort)
  }
}
