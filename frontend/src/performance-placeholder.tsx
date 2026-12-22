import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import type { Ref } from "react"
import { PublicationPanel } from "./maintenance-publication"
import { initialBindingMarker, maintenanceRequest, MaintenanceTimeout, maintenanceWrite, recursiveWrite } from "./maintenance-request"
import type { Milestone } from "./maintenance-publication"
import { RecursivePerformance } from "./recursive-performance"
import type { RecursiveBatch, FocusedSpec } from "./recursive-performance"
import { RecursiveCycleOutput } from "./recursive-cycle-output"
import type { CycleOutput, CycleWait } from "./recursive-cycle-output"

type Api = <T>(path: string, body?: unknown, method?: string, signal?: AbortSignal) => Promise<T>
export type MaintenanceSession = {
  id: string; version: number; name: string; revision: string
  bug_review: boolean; performance_review: boolean; interval_seconds: number
  next_at: number; status: string; reason: string
  cycle: { id: string; mode: string } | null; last_run: string | null; report: string | null
  batch?: RecursiveBatch | null
}
export type MaintenanceView = {
  session: MaintenanceSession | null; source: string | null; publication: string; usage: null; milestone?: Milestone | null
  cycle_output?: CycleOutput[] | null; cycle_wait?: CycleWait | null; skipped_unresolved_runs?: number
}

export function PerformanceButton({ buttonRef, open, disabled, onClick }: {
  buttonRef: Ref<HTMLButtonElement>; open: boolean; disabled: boolean; onClick: () => void
}) {
  return <button ref={buttonRef} type="button" className="primary" title="Open or focus the Performance window" aria-expanded={open} aria-controls={open ? "performance-placeholder" : undefined} disabled={disabled} onClick={onClick}>Performance</button>
}

export function PerformancePlaceholder({ api, files = [], unsavedNames = [], focused = null, onClose }: {
  api: Api
  files?: { name: string }[]; unsavedNames?: string[]; onClose: () => void
  focused?: FocusedSpec | null
}) {
  const close = useRef<HTMLButtonElement>(null)
  const client = useRef(api)
  client.current = api
  const [view, setView] = useState<MaintenanceView | null>(null)
  const [error, setError] = useState("")
  const [readError, setReadError] = useState("")
  const write = useSyncExternalStore(maintenanceWrite.subscribe, maintenanceWrite.getSnapshot, maintenanceWrite.getSnapshot)
  const recursive = useSyncExternalStore(recursiveWrite.subscribe, recursiveWrite.getSnapshot, recursiveWrite.getSnapshot)
  const busy = !!write.active || !!recursive.active
  const uncertain = !!write.marker
  const recursivePending = !!recursive.marker
  const [fresh, setFresh] = useState(false)
  const appliedLegacy = useRef<symbol | null>(null)
  const appliedRecursive = useRef<symbol | null>(null)
  const sequence = useRef(0)
  const alive = useRef(true)
  const session = view?.session
  // Only an explicit saved-file choice can create a binding. Editor focus is
  // independent, and choosing a file never changes an existing server binding.
  const [choice, setChoice] = useState("")
  const [savedChoice, setSavedChoice] = useState<{ name: string; revision: string } | null>(null)
  const [selectionError, setSelectionError] = useState("")
  const [selectionRefresh, setSelectionRefresh] = useState(0)
  useEffect(() => {
    setSavedChoice(null); setSelectionError("")
    if (!choice) return
    const controller = new AbortController()
    void maintenanceRequest(signal => client.current<{ name: string; revision: string }>(`/files/${encodeURIComponent(choice)}`, undefined, undefined, signal), undefined, controller.signal).then(document => {
      if (controller.signal.aborted) return
      if (document.name !== choice || typeof document.revision !== "string" || !document.revision) throw new Error("Saved file identity unavailable")
      setSavedChoice({ name: document.name, revision: document.revision })
    }).catch(e => { if (!controller.signal.aborted) setSelectionError(e instanceof MaintenanceTimeout ? "Saved selection timed out. Refresh saved selection to retry." : String(e)) })
    return () => controller.abort()
  }, [choice, selectionRefresh])
  const candidate = choice && files.some(f => f.name === choice) && savedChoice?.name === choice
    ? { ...savedChoice, dirty: unsavedNames.includes(choice) }
    : null
  const locked = busy || uncertain || recursivePending || !fresh
  const selectionLocked = locked || !!session?.cycle || !!session?.bug_review || !!session?.performance_review
  useEffect(() => {
    alive.current = true
    close.current?.focus()
    let disposed = false
    let controller: AbortController | undefined
    let timer: ReturnType<typeof setTimeout>
    const schedule = () => { if (!disposed) { clearTimeout(timer); timer = setTimeout(() => void refresh(), 5000) } }
    async function refresh() {
      if (disposed) return
      if (maintenanceWrite.getSnapshot().active) return
      const n = ++sequence.current
      controller = new AbortController()
      const signal = controller.signal
      const request = controller
      try {
        const next = await maintenanceRequest(s => client.current<MaintenanceView>("/maintenance/sessions", undefined, undefined, s), undefined, signal)
        if (!disposed && !signal.aborted && n === sequence.current) { setView(next); setReadError(""); setFresh(true) }
      } catch (e) {
        if (!disposed && !signal.aborted && n === sequence.current) {
          setFresh(false)
          setReadError(e instanceof MaintenanceTimeout ? "Maintenance read timed out; retrying shortly. Displayed state may be stale." : `${String(e)}. Unable to refresh maintenance state; retrying shortly. Displayed state may be stale.`)
        }
      } finally {
        // Settlement, not a repeating interval, starts the next poll. Writes still
        // invalidate this read via sequence, even if it resolves after their result.
        if (controller === request) {
          controller = undefined
          if (!maintenanceWrite.getSnapshot().active) schedule()
        }
      }
    }
    let lastLegacy = maintenanceWrite.getSnapshot().active
    let lastRecursive = recursiveWrite.getSnapshot().active
    const unsubscribeLegacy = maintenanceWrite.subscribe(() => {
      const previous = lastLegacy
      lastLegacy = maintenanceWrite.getSnapshot().active
      if (lastLegacy) {
        sequence.current++
        setFresh(false)
        clearTimeout(timer)
        controller?.abort()
      } else if (previous && previous !== appliedLegacy.current) {
        // Rejections, unknown outcomes and writes from a previous mount
        // all need readback before controls can act on server state again.
        void refresh()
      } else if (previous) schedule()
    })
    const unsubscribeRecursive = recursiveWrite.subscribe(() => {
      const previous = lastRecursive
      lastRecursive = recursiveWrite.getSnapshot().active
      sequence.current++
      if (!lastRecursive && previous !== appliedRecursive.current && !maintenanceWrite.getSnapshot().active) {
        clearTimeout(timer)
        controller?.abort()
        void refresh()
      }
    })
    void refresh()
    return () => { disposed = true; alive.current = false; unsubscribeLegacy(); unsubscribeRecursive(); sequence.current++; controller?.abort(); clearTimeout(timer) }
  }, [])

  function applyRecursiveView(next: MaintenanceView) {
    appliedRecursive.current = recursiveWrite.getSnapshot().active
    sequence.current++
    setView(next)
  }

  async function update(changes: Partial<MaintenanceSession> & { resume?: boolean }, bind = false) {
    const stopping = !bind && changes.bug_review === false && changes.performance_review === false
    const priorMarker = maintenanceWrite.getSnapshot().marker
    if (recursiveWrite.getSnapshot().marker || !view || !fresh || (priorMarker && !stopping)) return
    const name = bind ? candidate?.name : session?.name
    const revision = bind ? candidate?.revision : session?.revision
    if (!name || !revision || (bind && candidate?.dirty)) { setError("Select and save a spec, then bind it before enabling review."); return }
    const operation = maintenanceWrite.begin(priorMarker || (bind && !session ? initialBindingMarker : "true"))
    if (!operation) return
    setError("")
    let confirmed = false
    try {
      const next = await maintenanceRequest(signal => client.current<MaintenanceView>("/maintenance/sessions", {
        version: session?.version ?? 0, name, revision,
        bug_review: session?.bug_review ?? false, performance_review: session?.performance_review ?? false,
        interval_seconds: session?.interval_seconds ?? 900, rebind: bind, ...changes,
      }, "PUT", signal))
      confirmed = true
      if (alive.current) { appliedLegacy.current = operation; setView(next); setFresh(true); setReadError("") }
    } catch (e) {
      // These PUT rejections are pre-commit. A rejected recovery Stop still cannot
      // resolve the outcome of the earlier write.
      const status = (e as { status?: number })?.status
      confirmed = !priorMarker && status !== undefined && [400, 401, 403, 404, 409, 422].includes(status)
      if (alive.current) {
        setError(confirmed ? `${String(e)}. ${bind ? "Binding rejected; refresh the saved selection." : "Update rejected; this request made no change."}` : `${String(e)}. State may have changed; refresh before retrying.`)
      }
    } finally {
      maintenanceWrite.settle(operation, confirmed)
    }
  }
  async function action(path: string, body: unknown) {
    if (!fresh || maintenanceWrite.getSnapshot().marker || recursiveWrite.getSnapshot().marker) return
    const operation = maintenanceWrite.begin("true")
    if (!operation) return
    setError("")
    let confirmed = false
    try {
      const next = await maintenanceRequest(signal => client.current<MaintenanceView>(path, body, undefined, signal))
      confirmed = true
      if (alive.current) { appliedLegacy.current = operation; setView(next); setFresh(true); setReadError("") }
    } catch (e) {
      if (alive.current) setError(`${String(e)}. Refresh the session; never blindly retry an uncertain publication.`)
    } finally { maintenanceWrite.settle(operation, confirmed) }
  }
  const recoverInitialBinding = view && !session && fresh && !readError && !busy && !recursivePending && write.marker === initialBindingMarker
  function recoverBinding() {
    if (!recoverInitialBinding || recursiveWrite.getSnapshot().marker) return
    if (maintenanceWrite.clearIdleMarker(initialBindingMarker)) {
      setChoice("")
      setSavedChoice(null)
      setError("")
    }
  }
  const canEnable = !!view?.source && !!session
  if (session?.batch && view) return <section id="performance-placeholder" className="performance-placeholder" aria-labelledby="performance-heading" onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); onClose() } }}>
    <div className="maintenance-heading"><h2 id="performance-heading">Performance</h2><button ref={close} onClick={onClose}>Close Performance</button></div>
    {uncertain && !write.active && <div className="maintenance-summary">
      <p role="status">Legacy operation outcome unknown. Stopping also revokes the current batch’s admission.</p>
      <button disabled={busy || recursivePending || !fresh} onClick={() => void update({ bug_review: false, performance_review: false })}>Stop both reviews</button>
    </div>}
    {error && <p role="alert">{error}</p>}
    <RecursivePerformance api={api} view={view} focused={focused} unsavedNames={unsavedNames} readError={readError} legacyLocked={uncertain} onView={applyRecursiveView}>
      <RecursiveCycleOutput key={session.batch.id} api={api} batch={session.batch} active={!!session.cycle} runs={view.cycle_output} report={session.report} wait={view.cycle_wait} skipped={view.skipped_unresolved_runs} />
    </RecursivePerformance>
  </section>
  return <section id="performance-placeholder" className="performance-placeholder" aria-labelledby="performance-heading" onKeyDown={(event) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose() }
  }}>
    <div className="maintenance-heading">
      <h2 id="performance-heading">Performance</h2>
      <button ref={close} type="button" onClick={onClose}>Close Performance</button>
    </div>
    {view && (recursivePending || (!session?.bug_review && !session?.performance_review && !session?.cycle)) && <RecursivePerformance api={api} view={view} focused={focused} unsavedNames={unsavedNames} legacyLocked={!fresh || uncertain} onView={applyRecursiveView} />}
    {view && <div className="maintenance-review-settings">
      <div className="maintenance-summary">
        <p role="status">{session?.status ?? "Off"}</p>
        <button disabled={busy || recursivePending || !session || !fresh || (!uncertain && !session.bug_review && !session.performance_review && !session.cycle)} onClick={() => void update({ bug_review: false, performance_review: false })}>Stop both reviews</button>
      </div>
      <div className="maintenance-controls">
        <label><input type="checkbox" role="switch" checked={session?.bug_review ?? false} disabled={locked || (!session?.bug_review && !canEnable)} onChange={(e) => void update({ bug_review: e.target.checked })} /> Bug review</label>
        <label><input type="checkbox" role="switch" checked={session?.performance_review ?? false} disabled={locked || (!session?.performance_review && !canEnable)} onChange={(e) => void update({ performance_review: e.target.checked })} /> Performance review</label>
        {session?.status === "paused" && !session.cycle && <button disabled={locked} onClick={() => void update({ resume: true })}>Resume after review</button>}
      </div>
      {session?.reason && <p>{session.reason}</p>}
    </div>}
    <p className="maintenance-warning">Continuous, bounded source reviews. Closing this panel does not stop enabled sessions. Recurring model use can incur costs; there is no cumulative session budget.</p>
    {!view && !readError && <p role="status">{busy ? "Waiting for the pending maintenance response…" : "Loading maintenance state…"}</p>}
    {(readError || error) && <p role="alert">{readError || error}</p>}
    {uncertain && !busy && <p className="maintenance-warning" role="status">Operation outcome unknown. Reading state does not prove cancellation. Do not retry the operation. {session ? "Stop both reviews after fresh readback to revoke prior admission; retained work still needs reconciliation." : write.marker === initialBindingMarker ? "If a fresh read finds no initial binding, you can recover the selector. A late initial binding can only leave both reviews Off." : "No current session is available for Stop; wait for refreshed state."}</p>}
    {recoverInitialBinding && <button onClick={recoverBinding}>Recover pending binding</button>}
    {view && <>
      <div className="maintenance-binding">
        <p className="maintenance-source">Source: {view.source ?? "Not configured — configure the execution host in the backend."}<br />Bound spec: <output aria-label="Bound maintenance spec">{session?.name ?? "Not bound"}</output>{session && <> · saved revision <code>{session.revision.slice(0, 12)}</code></>}</p>
        <label htmlFor="maintenance-spec-choice">Spec to maintain</label>
        <select id="maintenance-spec-choice" value={choice} disabled={selectionLocked} onChange={e => { setSavedChoice(null); setChoice(e.target.value) }}>
          <option value="">Select a saved spec…</option>
          {files.map(file => <option key={file.name} value={file.name}>{file.name} — saved file{unsavedNames.includes(file.name) ? " (unsaved editor changes)" : ""}</option>)}
        </select>
        <p>Choose a saved spec explicitly, then bind its saved revision. The editor’s focused tab is never selected automatically.</p>
        <p>Binding keeps both reviews Off. The switches control the bound spec; changing editor tabs never retargets a session. Stop and reconcile owned work before rebinding.</p>
        {selectionError && <p role="alert">{selectionError}</p>}
        {choice && !candidate && !selectionError && <p role="status">Loading saved selection, or file no longer listed. Refresh the file list if needed.</p>}
        <div className="maintenance-controls">
          <button disabled={selectionLocked || !view.source || !candidate?.revision || !!candidate?.dirty} onClick={() => void update({}, true)}>Bind selected saved spec{candidate ? `: ${candidate.name}` : ""}</button>
          {choice && <button disabled={selectionLocked} onClick={() => { setSavedChoice(null); setSelectionRefresh(n => n + 1) }}>Refresh saved selection</button>}
        </div>
        {candidate?.dirty && <p>Save {candidate.name} in the editor before binding. Unsaved text is not uploaded.</p>}
      </div>
      <p>Publication requires a separate exact milestone review. Enabling a switch never authorizes GitHub issues, commits or pushes.</p>
      <p>Next normal cycle/retry: {session?.next_at ? new Date(session.next_at * 1000).toLocaleString() : "None"}. Stop and invalidated-cycle reconciliation bypass this delay. Scheduler installation is separate; a switch alone does not install cron or systemd.</p>
      <p>Usage: unknown (not zero). Last milestone: {view.milestone?.status ?? "none proposed"}.</p>
      {session && <PublicationPanel session={session} milestone={view.milestone} busy={locked} action={action} />}
      {session?.cycle && !session.bug_review && !session.performance_review && !view.milestone?.run_id && <button disabled={locked} onClick={() => void action("/maintenance/recover-reservation", { version: session.version })}>Reconcile stopped reservation</button>}
      {session?.cycle && <p>Owned {session.cycle.mode} cycle: <code>{session.cycle.id}</code>. Use the associated spec’s output to inspect its Builder/Integrator.</p>}
      {session?.last_run && <p>Last run: <code>{session.last_run}</code></p>}
      {session?.report && <details><summary>Last local findings (unverified agent report)</summary><pre>{session.report}</pre></details>}
    </>}
  </section>
}
