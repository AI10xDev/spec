import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { ApprovalControls, HandoffStatus, LaunchMode, pendingHandoff } from "./handoff"
import type { Handoff } from "./handoff"
const handoff: Handoff = { mode: "adaptive", status: "assessing", reason: "awaiting_validated_builder", child_id: null, authorization: null }
describe("adaptive handoff presentation", () => {
  it("polls only pending decisions, not failed or unknown claims", () => {
    expect(pendingHandoff()).toBe(false)
    for (const status of ["assessing", "eligible", "dispatching"]) expect(pendingHandoff({ ...handoff, status })).toBe(true)
    for (const status of ["needs_input", "paused", "awaiting_review", "unknown", "implementation", "started"]) expect(pendingHandoff({ ...handoff, status })).toBe(false)
  })
  it("discloses scope, ordinary cost and unsent-draft boundaries before launching", () => {
    const markup = renderToStaticMarkup(<LaunchMode mode="adaptive" disabled={false} onChange={() => {}} />)
    for (const text of ["Auto when safe", "Review plan first", "ordinary model costs", "not a safety guarantee", "Later drafts are not included"]) expect(markup).toContain(text)
    expect(markup).toContain('value="adaptive" selected=""')
  })
  it("retained reports have no mutation controls", () => {
    const markup = renderToStaticMarkup(<HandoffStatus handoff={handoff} disabled={false} readOnly onPause={() => {}} onChild={() => {}} />)
    expect(markup).not.toContain("<button")
  })
  it("unknown launch directs recovery instead of retry or approval", () => {
    const markup = renderToStaticMarkup(<HandoffStatus handoff={{ ...handoff, status: "unknown", child_id: "child", reason: "launch_interrupted_no_automatic_retry" }} disabled={false} readOnly={false} onPause={() => {}} onChild={() => {}} />)
    expect(markup).toContain("automatic retry is disabled")
    expect(markup).toContain("Load linked Integrator")
    expect(markup).not.toContain("Pause automatic handoff")
  })
  it("manual fallback is disabled for missing input and escapes reasons", () => {
    const markup = renderToStaticMarkup(<ApprovalControls blocker="Needs input <script>" status="completed" recoverable={false} disabled={false} adaptive onApprove={() => {}} onRefresh={() => {}} />)
    expect(markup).toContain("Review &amp; implement")
    expect(markup).toContain("disabled")
    expect(markup).not.toContain("<script>")
  })
})
