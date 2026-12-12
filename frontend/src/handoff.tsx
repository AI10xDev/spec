import "./handoff.css"
export type HandoffMode = "manual" | "adaptive"
export type Handoff = {
  mode: HandoffMode
  status: string
  reason: string
  child_id: string | null
  authorization: HandoffMode | null
}
export function pendingHandoff(handoff?: Handoff | null) {
  return !!handoff && ["assessing", "eligible", "dispatching"].includes(handoff.status)
}
export function needsHandoffRead(handoff?: Handoff | null) {
  // Unknown launch outcome prohibits another launch, not reads of the reserved
  // child. It can be observed between durable claim and child publication.
  return pendingHandoff(handoff) || !!handoff?.child_id
}
const reasons: Record<string, string> = {
  awaiting_validated_builder: "Waiting for a durable Builder assessment.",
  bounded_local_change: "The Builder assessed a bounded, reversible local change.",
  unanswered_input: "Needs input. Read the Builder report for the exact question, options and blocker; send feedback to revise it.",
  risk_requires_review: "Risk or side effects require manual review.",
  insufficient_evidence: "Scope, acceptance or validation evidence is insufficient for automatic implementation.",
  missing_assessment: "No supported structured assessment. Review the plan manually.",
  invalid_assessment: "The assessment is malformed. Review the plan manually.",
  unsupported_assessment: "Unsupported assessment version. Review the plan manually.",
  assessment_binding_mismatch: "Assessment does not match this Builder and snapshot.",
  launch_interrupted_no_automatic_retry: "Launch outcome is unknown. Recover the linked run; automatic retry is disabled.",
  durable_launch_claim: "Implementation launch reserved durably. Check the linked Integrator for actual results.",
  implementation_run: "This is the linked Integrator. Its run status, progress and logs are shown in this output panel; authorization alone does not confirm completion.",
  paused_by_user: "Automatic handoff was paused. Manual review remains available.",
  saved_spec_changed: "Saved spec changed. This automatic authorization cannot resume.",
  replacement_queued: "A replacement was queued. The old automatic authorization cannot resume.",
  admission_changed: "The saved spec, latest run, queue, or remote no longer matches.",
  stop_requested: "Stop revoked pending automatic implementation.",
  builder_feedback: "Feedback revoked automatic implementation. Revised Builders require manual review.",
  remote_changed: "The execution host changed. Start a new workflow.",
  builder_not_successful: "The Builder did not finish successfully.",
}
export function LaunchMode({ mode, disabled, onChange }: { mode: HandoffMode; disabled: boolean; onChange: (mode: HandoffMode) => void }) {
  return <div className="handoff-mode">
    <label>Implementation handoff <select aria-label="Implementation handoff" value={mode} disabled={disabled} onChange={(event) => onChange(event.target.value as HandoffMode)}>
      <option value="adaptive">Auto when safe</option><option value="manual">Review plan first</option>
    </select></label>
    <p className="hint">{mode === "adaptive" ? "Save & run assesses the saved snapshot and may automatically implement low-risk work in a fresh session. It can edit files, run tools and incur ordinary model costs. Pause or Stop is available. Risk assessment is not a safety guarantee." : "Save & run prepares a Builder report for your review before implementation."} Later drafts are not included and cannot stop server work. Saving changes revokes a pending automatic handoff; once started, stop the Integrator.</p>
  </div>
}
export function HandoffStatus({ handoff, disabled, readOnly, onPause, onChild }: { handoff?: Handoff | null; disabled: boolean; readOnly: boolean; onPause: () => void; onChild: () => void }) {
  if (!handoff) return null
  // Older backends copy the Builder's claim reason into the child's view.
  const reason = handoff.status === "implementation" && handoff.reason === "durable_launch_claim"
    ? "implementation_run" : handoff.reason
  return <section className="handoff-status" aria-label="Implementation handoff status">
    <strong>{handoff.mode === "adaptive" ? "Auto when safe" : "Review plan first"}: {handoff.status.replaceAll("_", " ")}</strong>
    <p>{reasons[reason] ?? reason.replaceAll("_", " ")}</p>
    {handoff.authorization && <p>Authorization: {handoff.authorization}. This is not a tool permission grant or proof of implementation success.</p>}
    {!readOnly && !handoff.child_id && pendingHandoff(handoff) && <button disabled={disabled} onClick={onPause}>Pause automatic handoff</button>}
    {handoff.child_id && <p>Linked Integrator: <code>{handoff.child_id}</code></p>}
    {!readOnly && handoff.child_id && <button disabled={disabled} onClick={onChild}>Load linked Integrator</button>}
  </section>
}
export function ApprovalControls({ blocker, status, recoverable, disabled, adaptive, onApprove, onRefresh }: { blocker: string | null; status: string; recoverable: boolean; disabled: boolean; adaptive: boolean; onApprove: (view: Window | null) => void; onRefresh: () => void }) {
  return <section className="builder-approval" aria-label="Builder approval">
    <p id="builder-approval-help">{blocker ?? "The validated Builder report is ready. Approval starts a fresh Integrator using the unchanged saved snapshot."}</p>
    {blocker && <span>Harness: {status}{recoverable ? " (completion not confirmed)" : ""}.</span>}
    <button className="primary" disabled={blocker !== null} aria-describedby="builder-approval-help" onClick={event => onApprove(event.currentTarget.ownerDocument.defaultView)}>{adaptive ? "Review & implement" : "Approve & implement"}</button>
    {blocker && <button disabled={disabled} onClick={onRefresh}>Refresh approval status</button>}
  </section>
}
