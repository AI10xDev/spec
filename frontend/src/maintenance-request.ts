// A response deadline is not server cancellation. Promise.race also bounds clients
// that ignore AbortSignal; callers must invalidate late responses and reconcile.
export class MaintenanceTimeout extends Error {
  constructor() { super("Maintenance response timed out") }
}

export async function maintenanceRequest<T>(operation: (signal: AbortSignal) => Promise<T>, milliseconds = 30000, lifetime?: AbortSignal): Promise<T> {
  lifetime?.throwIfAborted()
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancel: (() => void) | undefined
  try {
    const deadline = new Promise<never>((_, reject) => {
      cancel = () => { reject(lifetime?.reason); controller.abort(lifetime?.reason) }
      lifetime?.addEventListener("abort", cancel, { once: true })
      timer = setTimeout(() => {
        reject(new MaintenanceTimeout())
        controller.abort()
      }, milliseconds)
    })
    return await Promise.race([
      deadline,
      (async () => operation(controller.signal))(),
    ])
  } finally {
    clearTimeout(timer)
    if (cancel) lifetime?.removeEventListener("abort", cancel)
  }
}

// Writes belong to the browser tab, not the popup. Persist only the recovery
// marker across reloads; a transport wait/token is only valid in this page.
export function maintenanceOperations(key: string) {
  type Snapshot = { active: symbol | null; marker: string }
  let state: Snapshot | undefined
  let superseding = false
  const listeners = new Set<() => void>()
  function getSnapshot(): Snapshot {
    if (!state) {
      let marker = ""
      try { marker = sessionStorage.getItem(key) ?? "" } catch { /* In-memory fallback. */ }
      state = { active: null, marker }
    }
    return state
  }
  function publish(next: Snapshot) {
    state = next
    try { if (next.marker) sessionStorage.setItem(key, next.marker); else sessionStorage.removeItem(key) } catch { /* In-memory fallback. */ }
    for (const listener of listeners) listener()
  }
  return {
    getSnapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    begin(marker: string, supersede = false) {
      const current = getSnapshot()
      if (supersede && current.marker && marker !== current.marker) return null
      if (current.active && (!supersede || superseding)) return null
      superseding = supersede
      const active = Symbol()
      publish({ active, marker })
      return active
    },
    isCurrent(active: symbol) { return getSnapshot().active === active },
    settle(active: symbol, confirmed: boolean) {
      const current = getSnapshot()
      if (current.active === active) publish({ active: null, marker: confirmed ? "" : current.marker })
    },
    clearIdleMarker(marker: string) {
      const current = getSnapshot()
      if (current.active || current.marker !== marker) return false
      publish({ active: null, marker: "" })
      return true
    },
  }
}

export const maintenanceWrite = maintenanceOperations("spec.maintenance.uncertain.v1")
export const initialBindingMarker = "initial-bind"
export const recursiveWrite = maintenanceOperations("spec.recursive.pending.v1")
