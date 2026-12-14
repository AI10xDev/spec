import { useEffect, useRef, useState } from "react"
import type { Ref } from "react"
import { PublicationPanel } from "./maintenance-publication"
import { maintenanceRequest, hasUncertainMaintenanceOperation, markMaintenanceUncertain } from "./maintenance-request"
import type { Milestone } from "./maintenance-publication"
import { RecursivePerformance } from "./recursive-performance"
import type { RecursiveBatch, FocusedSpec } from "./recursive-performance"
import { LogOutput } from "./highlighting"
import { RecoveryNotice } from "./recovery-notice"
import type { Output } from "./tabs"

type Api = <T>(path: string, body?: unknown, method?: string, signal?: AbortSignal) => Promise<T>
export type MaintenanceSession = {
  id: string; version: number; name: string; revision: string
  bug_review: boolean; performance_review: boolean; interval_seconds: number
  next_at: number; status: string; reason: string
  cycle: { id: string; mode: string } | null; last_run: string | null; report: string | null
  batch?: RecursiveBatch | null
}
type CycleOutput = Output & { commit?: boolean }
export type MaintenanceView = { session: MaintenanceSession | null; source: string | null; publication: string; usage: null; milestone?: Milestone | null; cycle_output?: CycleOutput[] | null }

function RecursiveCycleOutput({ runs, report }: { runs?: CycleOutput[] | null; report: string | null }) {
  return <section aria-label="Recursive cycle output" className="recursive-cycle-output">
    <h3>Cycle output</h3>
    {runs?.map(run => {
      const stage = run.commit ? "Local commit" : run.stage === "integrator" ? "Integrator" : "Builder"
      return <div key={run.id}>
        <h4>{stage} · {run.status}</h4>
        <RecoveryNotice output={run} />
        {run.truncated && <p>Showing the latest 32 KiB of output.</p>}
        <pre className="output" aria-label={`${stage} output`} tabIndex={0}><LogOutput value={run.output} /></pre>
      </div>
    })}
    {!runs?.length && <p>No cycle output yet.</p>}
    {report && <details><summary>Last cycle report — unverified</summary><pre>{report}</pre></details>}
  </section>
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
  const [busy, setBusy] = useState(false)
  const [uncertain, setUncertain] = useState(hasUncertainMaintenanceOperation)
  const [fresh, setFresh] = useState(false)
  const mutation = useRef(0)
  function uncertainty(value: boolean) { markMaintenanceUncertain(value); if (alive.current) setUncertain(value) }
  const sequence = useRef(0)
  const updating = useRef(false)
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
    void client.current<{ name: string; revision: string }>(`/files/${encodeURIComponent(choice)}`, undefined, undefined, controller.signal).then(document => {
      if (controller.signal.aborted) return
      if (document.name !== choice || typeof document.revision !== "string" || !document.revision) throw new Error("Saved file identity unavailable")
      setSavedChoice({ name: document.name, revision: document.revision })
    }).catch(e => { if (!controller.signal.aborted) setSelectionError(String(e)) })
    return () => controller.abort()
  }, [choice, selectionRefresh])
  const candidate = choice && files.some(f => f.name === choice) && savedChoice?.name === choice
    ? { ...savedChoice, dirty: unsavedNames.includes(choice) }
    : null
  const selectionLocked = busy || uncertain || !!session?.cycle || !!session?.bug_review || !!session?.performance_review
  useEffect(() => {
    alive.current = true
    close.current?.focus()
    let disposed = false
    let controller: AbortController | undefined
    let timer: ReturnType<typeof setTimeout>
    const schedule = () => { if (!disposed) timer = setTimeout(() => void refresh(), 5000) }
    async function refresh() {
      if (disposed) return
      if (updating.current) { schedule(); return }
      const n = ++sequence.current
      controller = new AbortController()
      const signal = controller.signal
      // Only reads are retried. A hung read must not hold the panel indefinitely.
      const timeout = setTimeout(() => controller?.abort(), 30000)
      try {
        const next = await client.current<MaintenanceView>("/maintenance/sessions", undefined, undefined, signal)
        if (!disposed && !signal.aborted && n === sequence.current) { setView(next); setError(""); setFresh(true) }
      } catch (e) {
        if (!disposed && n === sequence.current) setError(signal.aborted ? "Maintenance read timed out; retrying shortly. Displayed state may be stale." : `${String(e)}. Unable to refresh maintenance state; retrying shortly. Displayed state may be stale.`)
      } finally {
        clearTimeout(timeout)
        // Settlement, not a repeating interval, starts the next poll. Writes still
        // invalidate this read via sequence, even if it resolves after their result.
        schedule()
      }
    }
    void refresh()
    return () => { disposed = true; alive.current = false; sequence.current++; controller?.abort(); clearTimeout(timer) }
  }, [])

  async function update(changes: Partial<MaintenanceSession> & { resume?: boolean }, bind = false) {
    const stopping = !bind && changes.bug_review === false && changes.performance_review === false
    if (updating.current || !view || (uncertain && (!stopping || !fresh))) return
    const name = bind ? candidate?.name : session?.name
    const revision = bind ? candidate?.revision : session?.revision
    if (!name || !revision || (bind && candidate?.dirty)) { setError("Select and save a spec, then bind it before enabling review."); return }
    const operation = ++mutation.current
    updating.current = true; sequence.current++; setBusy(true); setFresh(false); setError(""); uncertainty(true)
    try {
      const next = await maintenanceRequest(signal => client.current<MaintenanceView>("/maintenance/sessions", {
        version: session?.version ?? 0, name, revision,
        bug_review: session?.bug_review ?? false, performance_review: session?.performance_review ?? false,
        interval_seconds: session?.interval_seconds ?? 900, rebind: bind, ...changes,
      }, "PUT", signal))
      if (alive.current && operation === mutation.current) { setView(next); uncertainty(false); setFresh(true) }
    } catch (e) {
      // Rebind conflicts are pre-admission rejections in maintenance::update,
      // not ambiguous writes. Never use a failed Stop to clear prior uncertainty.
      const rejectedBinding = bind && !uncertain && (e as { status?: number })?.status === 409
      if (alive.current) {
        if (rejectedBinding) uncertainty(false)
        setError(rejectedBinding ? `${String(e)}. Binding rejected; refresh the saved selection and session.` : `${String(e)}. State may have changed; refresh before retrying.`)
      }
    } finally {
      updating.current = false
      if (alive.current) setBusy(false)
    }
  }
  async function action(path: string, body: unknown) {
    if (updating.current || uncertain) return
    const operation = ++mutation.current
    updating.current = true; sequence.current++; setBusy(true); setFresh(false); setError(""); uncertainty(true)
    try {
      const next = await maintenanceRequest(signal => client.current<MaintenanceView>(path, body, undefined, signal))
      if (alive.current && operation === mutation.current) { setView(next); uncertainty(false); setFresh(true) }
    } catch (e) {
      if (alive.current) setError(`${String(e)}. Refresh the session; never blindly retry an uncertain publication.`)
    } finally { updating.current = false; if (alive.current) setBusy(false) }
  }
  const canEnable = !!view?.source && !!session
  if (session?.batch && view) return <section id="performance-placeholder" className="performance-placeholder" aria-labelledby="performance-heading" onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); onClose() } }}>
    <div className="maintenance-heading"><h2 id="performance-heading">Performance</h2><button ref={close} onClick={onClose}>Close Performance</button></div>
    <RecursivePerformance api={api} view={view} focused={focused} unsavedNames={unsavedNames} readError={error} onView={next => { sequence.current++; setView(next) }} />
    <p>{session.reason}</p>
    <RecursiveCycleOutput runs={view.cycle_output} report={session.report} />
  </section>
  return <section id="performance-placeholder" className="performance-placeholder" aria-labelledby="performance-heading" onKeyDown={(event) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose() }
  }}>
    <div className="maintenance-heading">
      <h2 id="performance-heading">Performance</h2>
      <button ref={close} type="button" onClick={onClose}>Close Performance</button>
    </div>
    {view && !session?.bug_review && !session?.performance_review && !session?.cycle && <RecursivePerformance api={api} view={view} focused={focused} unsavedNames={unsavedNames} legacyLocked={busy || uncertain} onView={next => { sequence.current++; setView(next) }} />}
    {view && <>
      <div className="maintenance-summary">
        <p role="status">{session?.status ?? "Off"}</p>
        <button disabled={busy || !session || (uncertain && !fresh) || (!uncertain && !session.bug_review && !session.performance_review && !session.cycle)} onClick={() => void update({ bug_review: false, performance_review: false })}>Stop both reviews</button>
      </div>
      <div className="maintenance-controls">
        <label><input type="checkbox" role="switch" checked={session?.bug_review ?? false} disabled={busy || uncertain || (!session?.bug_review && !canEnable)} onChange={(e) => void update({ bug_review: e.target.checked })} /> Bug review</label>
        <label><input type="checkbox" role="switch" checked={session?.performance_review ?? false} disabled={busy || uncertain || (!session?.performance_review && !canEnable)} onChange={(e) => void update({ performance_review: e.target.checked })} /> Performance review</label>
        {session?.status === "paused" && !session.cycle && <button disabled={busy || uncertain} onClick={() => void update({ resume: true })}>Resume after review</button>}
      </div>
      {session?.reason && <p>{session.reason}</p>}
    </>}
    <p>Continuous, bounded source reviews. Closing this panel does not stop enabled sessions. Recurring model use can incur costs; there is no cumulative session budget.</p>
    {!view && !error && <p role="status">Loading maintenance state…</p>}
    {error && <p role="alert">{error}</p>}
    {uncertain && !busy && <p role="status">Operation outcome unknown. Reading state does not prove cancellation. Do not retry the operation. Stop both reviews after fresh readback to revoke prior admission; retained work still needs reconciliation.</p>}
    {view && <>
      <p style={{ overflowWrap: "anywhere" }}>Source: {view.source ?? "Not configured — configure the execution host in the backend."}<br />Bound spec: <output aria-label="Bound maintenance spec">{session?.name ?? "Not bound"}</output>{session && <> · saved revision <code>{session.revision.slice(0, 12)}</code></>}</p>
      <div className="maintenance-binding">
        <label htmlFor="maintenance-spec-choice">Spec to maintain</label>
        <select id="maintenance-spec-choice" value={choice} disabled={selectionLocked} onChange={e => setChoice(e.target.value)}>
          <option value="">Select a saved spec…</option>
          {files.map(file => <option key={file.name} value={file.name}>{file.name} — saved file{unsavedNames.includes(file.name) ? " (unsaved editor changes)" : ""}</option>)}
        </select>
        <p>Choose a saved spec explicitly, then bind its saved revision. The editor’s focused tab is never selected automatically.</p>
        <p>Binding keeps both reviews Off. The switches control the bound spec; changing editor tabs never retargets a session. Stop and reconcile owned work before rebinding.</p>
        {selectionError && <p role="alert">{selectionError}</p>}
        {choice && !candidate && !selectionError && <p role="status">Loading saved selection, or file no longer listed. Refresh the file list if needed.</p>}
        <button disabled={selectionLocked || !view.source || !candidate?.revision || !!candidate?.dirty} onClick={() => void update({}, true)}>Bind selected saved spec{candidate ? `: ${candidate.name}` : ""}</button>
        {choice && <button disabled={selectionLocked} onClick={() => setSelectionRefresh(n => n + 1)}>Refresh saved selection</button>}
        {candidate?.dirty && <p>Save {candidate.name} in the editor before binding. Unsaved text is not uploaded.</p>}
      </div>
      <p>Publication requires a separate exact milestone review. Enabling a switch never authorizes GitHub issues, commits or pushes.</p>
      <p>Next normal cycle/retry: {session?.next_at ? new Date(session.next_at * 1000).toLocaleString() : "None"}. Stop and invalidated-cycle reconciliation bypass this delay. Scheduler installation is separate; a switch alone does not install cron or systemd.</p>
      <p>Usage: unknown (not zero). Last milestone: {view.milestone?.status ?? "none proposed"}.</p>
      {session && <PublicationPanel session={session} milestone={view.milestone} busy={busy || uncertain} action={action} />}
      {session?.cycle && !session.bug_review && !session.performance_review && !view.milestone?.run_id && <button disabled={busy || uncertain} onClick={() => void action("/maintenance/recover-reservation", { version: session.version })}>Reconcile stopped reservation</button>}
      {session?.cycle && <p style={{ overflowWrap: "anywhere" }}>Owned {session.cycle.mode} cycle: <code>{session.cycle.id}</code>. Use the associated spec’s output to inspect its Builder/Integrator.</p>}
      {session?.last_run && <p style={{ overflowWrap: "anywhere" }}>Last run: <code>{session.last_run}</code></p>}
      {session?.report && <details><summary>Last local findings (unverified agent report)</summary><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{session.report}</pre></details>}
    </>}
  </section>
}
