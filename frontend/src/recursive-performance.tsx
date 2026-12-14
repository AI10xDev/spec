import { useEffect, useRef, useState } from "react"
import type { ReactNode } from "react"
import { maintenanceRequest } from "./maintenance-request"
import "./recursive-performance.css"
import type { MaintenanceView } from "./performance-placeholder"
export type FocusedSpec = { name: string; revision: string | null; dirty: boolean; nonempty: boolean }
export type RecursiveBatch = {
  id: string; status: string; head: string; scope: string[]; author_name: string; author_email: string
  reserved: number; completed: number; deadline: number; clean_sweeps: number; ledger_revision: number
  no_progress_cycles?: number
  binding: { task: { base: string }; repository_url?: string }; feedback: { id: string; text: string; consumed: boolean }[]
  coverage: { area: string; complete: boolean; evidence: string[] }[]
  hypotheses: { id: string; severity: string; claim: string; disposition: string; evidence: string[] }[]
  cycle_history?: { id: string; number: number; outcome: "settled" | "stopped" }[]
}
type Api = <T>(path: string, body?: unknown, method?: string, signal?: AbortSignal) => Promise<T>
const key = "spec.recursive.pending.v1"
function pending() { try { return sessionStorage.getItem(key) ?? "" } catch { return "" } }
function remember(id: string) { try { if (id) sessionStorage.setItem(key, id); else sessionStorage.removeItem(key) } catch { /* no credential or text storage */ } }
function uuid() {
  const a = crypto.getRandomValues(new Uint8Array(16)); a[6] = (a[6] & 15) | 64; a[8] = (a[8] & 63) | 128
  const h = [...a].map(x => x.toString(16).padStart(2, "0")).join("")
  return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`
}
export function RecursivePerformance({ api, view, focused, unsavedNames, readError, legacyLocked, onView, children }: { api: Api; view: MaintenanceView; focused: FocusedSpec | null; unsavedNames: string[]; readError?: string; legacyLocked?: boolean; onView: (v: MaintenanceView) => void; children?: ReactNode }) {
  const [captured] = useState(focused)
  const s = view.session; const b = s?.batch
  const repository = b?.binding.repository_url
  const [target, setTarget] = useState<"repository" | "spec">(() => b && !repository ? "spec" : "repository")
  const [url, setUrl] = useState(repository ?? "")
  const [scope, setScope] = useState(() => b?.scope.join("\n") ?? "Correctness and reliability\nMeasured performance and maintainability")
  const [author, setAuthor] = useState(b?.author_name ?? ""); const [email, setEmail] = useState(b?.author_email ?? "")
  const [message, setMessage] = useState(""); const [scopeChange, setScopeChange] = useState(false)
  const [pendingId, setPending] = useState(pending); const [unknown, setUnknown] = useState(() => !!pending())
  const [busy, setBusy] = useState(false); const [error, setError] = useState("")
  const seq = useRef(0); const live = useRef(true); const locked = useRef(false)
  useEffect(() => { live.current = true; return () => { live.current = false; seq.current++ } }, [])
  const saved = b && !repository ? { name: s!.name, revision: s!.revision } : null
  const draftSpec = captured ?? saved
  const draftDirty = !!captured?.dirty || !!draftSpec && unsavedNames.includes(draftSpec.name)
  const approveDirty = !!saved && (unsavedNames.includes(saved.name) || captured?.name === saved.name && captured.dirty)
  async function send(action: string, body: unknown, id: string, cancelling = false) {
    if (locked.current && !cancelling) return
    const n = ++seq.current; locked.current = true; setBusy(true); setError("")
    setPending(id); remember(id)
    try {
      const next = await maintenanceRequest(signal => api<MaintenanceView>(`/maintenance/recursive/${action}`, body, "POST", signal))
      if (live.current && n === seq.current) { onView(next); setUnknown(false); setPending(""); remember(""); if (action === "feedback") setMessage("") }
    } catch (e) {
      if (live.current && n === seq.current) {
        const status = (e as { status?: number })?.status
        // These draft rejections happen before a batch can be written. A timed
        // out/disconnected request still requires the exact-ID cancellation.
        if (action === "draft" && (status === 400 || status === 409 || status === 502)) {
          setPending(""); remember(""); setUnknown(false); setError(String(e))
        } else {
          setUnknown(true); setError(`${String(e)}. Outcome unconfirmed; do not retry. Cancel this exact batch, or inspect its state.`)
        }
      }
    }
    finally { if (live.current && n === seq.current) { locked.current = false; setBusy(false) } }
  }
  const validTarget = target === "repository" ? !!url.trim() : !!draftSpec?.revision && !draftDirty && (!captured || captured.nonempty)
  const canDraft = !busy && !unknown && !legacyLocked && !s?.cycle && !s?.bug_review && !s?.performance_review && !!view.source && validTarget && !!author.trim() && email.includes("@")
  const cancelId = pendingId || b?.id
  const showDraftForm = !b || !["draft", "running", "cancelling"].includes(b.status)
  const displayedSpec = showDraftForm ? draftSpec : saved
  const showSaved = !!b && !repository && !showDraftForm || target === "spec" && showDraftForm
  const targetDirty = b?.status === "draft" ? approveDirty : showDraftForm && target === "spec" && draftDirty
  return <div role="dialog" aria-modal="false" aria-label="Recursive performance" className="recursive-performance">
    <h3>Recursive performance review</h3>
    <div className="maintenance-controls">
      <button type="button" disabled={!cancelId} onClick={() => cancelId && void send("cancel", { id: cancelId }, cancelId, true)}>Cancel recursive batch</button>
      {b?.status === "draft" && <button type="button" disabled={busy || unknown || approveDirty} onClick={() => void send("approve", { id: b.id, version: s!.version }, b.id)}>Approve &amp; run</button>}
    </div>
    {b && <p role="status" aria-label="Batch progress">Batch: {b.status} · {b.completed}/{b.reserved} cycles settled/reserved · clean sweeps {b.clean_sweeps}/2 · {b.deadline ? `deadline ${new Date(b.deadline * 1000).toLocaleString()}` : "not approved"}<br />Base: <code>{b.binding.task.base}</code><br />Task HEAD: <code>{b.head}</code></p>}
    {b && s?.reason && <p>{s.reason}</p>}
    {b?.status === "running" && b.no_progress_cycles === 1 && <p>One cycle made no material progress. A second in a row will pause the batch.</p>}
    {repository && b?.status === "running" && s?.status === "waiting" && b.reserved === 0 && !view.cycle_wait && <p>Preparing the pinned repository for the first cycle…</p>}
    {readError && <p role="alert">{readError}</p>}
    {children}
    {repository && <p>Attached GitHub repository: <strong>{repository}</strong></p>}
    {showSaved && <p>Captured spec: <strong>{displayedSpec?.name ?? "No focused spec"}</strong> · revision <code>{displayedSpec?.revision?.slice(0,12) ?? "unsaved"}</code>. Changing editor tabs does not retarget this review.</p>}
    <p>Execution host: {view.source ?? "not configured"}</p>
    <p><strong>One approval: at most 10 cycles or 60 minutes.</strong> Automatic validated local fixes and task-branch commits only. No push, publication or source-branch changes. Model use incurs costs; usage is unknown, not zero. Safety/resource pauses are not exhaustion.</p>
    <p>Cancel revokes admission; remote cancellation may remain unconfirmed. Close only hides this window. Retained work/evidence are never discarded on Stop or exhaustion.</p>
    {targetDirty && <p role="alert">Save the captured spec, then close and reopen Performance to capture its saved revision.</p>}
    {unknown && <p role="status">Operation outcome unknown. Cancel remains available, including before a draft response arrives.</p>}
    {error && <p role="alert">{error}</p>}
    {showDraftForm && <fieldset disabled={busy || unknown || legacyLocked || !!s?.cycle}>
      <legend>Prepare a batch (does not run)</legend>
      {draftSpec && <label>Batch target<select value={target} onChange={e => setTarget(e.target.value === "spec" ? "spec" : "repository")}>
        <option value="repository">GitHub repository</option>
        <option value="spec">Captured saved spec</option>
      </select></label>}
      {target === "repository" && <>
        <label>GitHub repository URL<input type="url" value={url} onChange={e => setUrl(e.target.value)} placeholder="https://github.com/ai10xdev/spec" maxLength={180} /></label>
        <p>Use a trusted public repository. Review pins the default branch’s current commit. No editor spec is needed.</p>
      </>}
      <label>Coverage areas, one per line<textarea aria-label="Recursive coverage" value={scope} onChange={e => setScope(e.target.value)} rows={3} /></label>
      <label>Commit author name<input aria-label="Commit author name" value={author} onChange={e => setAuthor(e.target.value)} maxLength={200} /></label>
      <label>Commit author email<input aria-label="Commit author email" value={email} onChange={e => setEmail(e.target.value)} maxLength={200} /></label>
      <button type="button" disabled={!canDraft} onClick={() => {
        const id = uuid()
        const binding = target === "repository"
          ? { repository_url: url.trim() }
          : { name: draftSpec!.name, revision: draftSpec!.revision }
        void send("draft", { id, version: s?.version ?? 0, ...binding, scope: scope.split("\n").map(x => x.trim()).filter(Boolean), author_name: author, author_email: email }, id)
      }}>Review recursive batch</button>
    </fieldset>}
    {b?.status === "draft" && <><p>Reviewed coverage: {b.scope.join("; ")}</p><p>Commit identity: {b.author_name} &lt;{b.author_email}&gt;</p></>}
    {b && <>
      <h4>Active feedback loop</h4>
      <p>Messages are acknowledged only after persistence, used at safe cycle boundaries, and never grant approval. Mark scope changes to cancel and require a new review.</p>
      <ol aria-live="polite">{b.feedback.map(m => <li key={m.id}>{m.text} — {m.consumed ? "included in cycle context" : "persisted; awaiting boundary"}</li>)}</ol>
      <label>Feedback<textarea aria-label="Recursive feedback" value={message} onChange={e => setMessage(e.target.value)} maxLength={2048} rows={2} /></label>
      <label><input type="checkbox" checked={scopeChange} onChange={e=>setScopeChange(e.target.checked)} /> Changes scope — cancel admission</label>
      <button type="button" disabled={busy || unknown || !message.trim()} onClick={() => void send("feedback", { id:b.id, version:s!.version, message_id:uuid(), text:message, scope_change:scopeChange }, b.id)}>Send feedback</button>
      <details><summary>Evidence ledger — unverified agent claims</summary>
        <ul>{b.coverage.map(c=><li key={c.area}>{c.area}: {c.complete ? "complete" : "pending"}<pre>{c.evidence.join("\n")}</pre></li>)}</ul>
        <ul>{b.hypotheses.map(h=><li key={h.id}>{h.id} · {h.severity} · {h.disposition}: {h.claim}<pre>{h.evidence.join("\n")}</pre></li>)}</ul>
      </details>
    </>}
  </div>
}
