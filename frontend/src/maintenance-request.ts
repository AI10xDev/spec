// A response deadline is not server cancellation. Promise.race also bounds clients
// that ignore AbortSignal; callers must invalidate late responses and reconcile.
export async function maintenanceRequest<T>(operation: (signal: AbortSignal) => Promise<T>, milliseconds = 30000): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new Error("Maintenance response timed out"))
        }, milliseconds)
      }),
    ])
  } finally { clearTimeout(timer) }
}

const key = "spec.maintenance.uncertain.v1"
let uncertain = false
export function hasUncertainMaintenanceOperation(): boolean {
  try { return uncertain || sessionStorage.getItem(key) === "true" } catch { return uncertain }
}
export function markMaintenanceUncertain(value: boolean) {
  uncertain = value
  try { if (value) sessionStorage.setItem(key, "true"); else sessionStorage.removeItem(key) } catch { /* In-memory fallback. */ }
}
