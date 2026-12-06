import { useState } from "react"
import type { MaintenanceSession } from "./performance-placeholder"

export type Milestone = {
  review_hash: string; evidence: string; status: string; run_id: string | null
  plan: { id: string; generation: number; action: "issue" | "commit_push"; title: string; body: string
    target: { repository: string; branch: string; login: string }
    artifact: { base: string; diff: string; files: { path: string; mode: string }[] } }
  result: { published: boolean; source_current: boolean } | null
}
type Action = (path: string, body: unknown) => Promise<void>
export function PublicationPanel({ session, milestone, busy, action }: {
  session: MaintenanceSession; milestone?: Milestone | null; busy: boolean; action: Action
}) {
  const [repository, repo] = useState("")
  const [branch, ref] = useState("")
  const [login, user] = useState("")
  const [kind, setKind] = useState("commit_push")
  const [title, setTitle] = useState("")
  const [body, setBody] = useState("")
  const enabled = session.bug_review || session.performance_review
  return <section className="maintenance-publication" aria-label="Milestone publication">
    <h3>Exact milestone publication</h3>
    <p>Each issue or commit/push requires its own review. Approval starts one supervised Integrator; command review still applies. Agent reports are not independently verified test or benchmark evidence.</p>
    {session.status === "review_required" && enabled && (!milestone || ["rejected", "changes_requested"].includes(milestone.status)) && !milestone?.run_id && <form onSubmit={e => {
      e.preventDefault()
      void action("/maintenance/proposal", { version: session.version, repository, branch, login, action: kind, title, body })
    }}>
      <label>GitHub owner/repository<input required value={repository} onChange={e => repo(e.target.value)} placeholder="Explicit AI10x owner/repository" /></label>
      <label>Destination branch<input required value={branch} onChange={e => ref(e.target.value)} /></label>
      <label>Expected GitHub login<input required value={login} onChange={e => user(e.target.value)} /></label>
      <label>Publication action<select value={kind} onChange={e => setKind(e.target.value)}><option value="commit_push">Commit and non-force push</option><option value="issue">Create a sanitized issue</option></select></label>
      <label>Exact title / commit subject<input required maxLength={200} value={title} onChange={e => setTitle(e.target.value)} /></label>
      <label>Exact sanitized body<textarea maxLength={8192} value={body} onChange={e => setBody(e.target.value)} /></label>
      <button disabled={busy}>Prepare publication proposal — no publication yet</button>
    </form>}
    {milestone && <>
      <p role="status">Publication: {milestone.status}</p>
      <p>Action: {milestone.plan.action}. Destination: <code>{milestone.plan.target.repository}</code>, branch <code>{milestone.plan.target.branch}</code>. Expected account: {milestone.plan.target.login}.</p>
      <p>Base: <code>{milestone.plan.artifact.base}</code>. Review fingerprint: <code>{milestone.review_hash}</code>.</p>
      <details open={milestone.status === "awaiting_review"}><summary>Exact publication contents</summary>
        <h4>{milestone.plan.title}</h4><pre>{milestone.plan.body}</pre>
        <ul>{milestone.plan.artifact.files.map(f => <li key={f.path}>{f.path} ({f.mode})</li>)}</ul>
        <pre aria-label="Exact milestone diff">{milestone.plan.artifact.diff || "No source patch (issue proposal only)."}</pre>
        <h4>Associated validation evidence — unverified agent report</h4><pre>{milestone.evidence}</pre>
      </details>
      {milestone.status === "awaiting_review" && <ReviewControls key={milestone.review_hash} session={session} milestone={milestone} disabled={busy || !enabled} action={action} />}
      {milestone.run_id && <><p>Owned publication run: <code>{milestone.run_id}</code>. Stop cannot undo a completed external action.</p><button disabled={busy || !session.cycle} onClick={() => void action("/maintenance/reconcile", {})}>Reconcile publication — read only</button></>}
      {milestone.result?.published && <p>External result confirmed. {milestone.result.source_current ? "Source revision is current." : "Source refresh required; dirty or deployed source is never reset automatically."}</p>}
    </>}
  </section>
}
function ReviewControls({ session, milestone, disabled, action }: {
  session: MaintenanceSession; milestone: Milestone; disabled: boolean; action: Action
}) {
  const [validated, validation] = useState(false)
  const [disclosure, disclose] = useState(false)
  const decide = (decision: string) => action("/maintenance/review", { version: session.version, review_hash: milestone.review_hash, decision, validated, disclosure_reviewed: disclosure })
  return <div className="maintenance-review">
    <label><input type="checkbox" checked={validated} onChange={e => validation(e.target.checked)} /> I reviewed correctness evidence and, for a performance claim, comparable before/after measurements and noise limits.</label>
    <label><input type="checkbox" checked={disclosure} onChange={e => disclose(e.target.checked)} /> I reviewed all displayed contents for secrets/private data and authorize disclosure to this exact destination.</label>
    <button disabled={disabled || !validated || !disclosure} onClick={() => void decide("approve")}>Approve this exact publication</button>
    <button disabled={disabled} onClick={() => void decide("reject")}>Reject publication</button>
    <button disabled={disabled} onClick={() => void decide("request_changes")}>Request publication changes</button>
  </div>
}
