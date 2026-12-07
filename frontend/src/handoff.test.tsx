import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { ApprovalControls, HandoffStatus, LaunchMode, needsHandoffRead, pendingHandoff } from "./handoff"
import type { Handoff } from "./handoff"
const handoff: Handoff = { mode: "adaptive", status: "assessing", reason: "awaiting_validated_builder", child_id: null, authorization: null }
describe("adaptive handoff presentation", () => {
  it("polls only pending decisions, not failed or unknown claims", () => {
    expect(pendingHandoff()).toBe(false)
    for (const status of ["assessing", "eligible", "dispatching"]) expect(pendingHandoff({ ...handoff, status })).toBe(true)
    for (const status of ["needs_input", "paused", "awaiting_review", "unknown", "implementation", "started"]) expect(pendingHandoff({ ...handoff, status })).toBe(false)
  })
  it("keeps reserved-child reads active without treating unknown outcomes as pending authorization", () => {
    expect(needsHandoffRead()).toBe(false)
    expect(needsHandoffRead(handoff)).toBe(true)
    for (const status of ["started", "unknown", "dispatching"]) {
      expect(needsHandoffRead({ ...handoff, status, child_id: "reserved-child" })).toBe(true)
    }
    expect(pendingHandoff({ ...handoff, status: "unknown", child_id: "reserved-child" })).toBe(false)
    for (const status of ["paused", "needs_input", "unknown", "implementation"]) {
      expect(needsHandoffRead({ ...handoff, status })).toBe(false)
    }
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
  for (const reason of ["durable_launch_claim", "implementation_run"]) {
    it(`describes the current Integrator instead of an absent link (${reason})`, () => {
      const markup = renderToStaticMarkup(<HandoffStatus handoff={{ ...handoff, status: "implementation", reason, authorization: "adaptive" }} disabled={false} readOnly={false} onPause={() => {}} onChild={() => {}} />)
      expect(markup).toContain("This is the linked Integrator")
      expect(markup).not.toContain("Check the linked Integrator")
      expect(markup).not.toContain("Load linked Integrator")
      expect(markup).not.toContain("reserved durably")
    })
  }
  it("manual fallback is disabled for missing input and escapes reasons", () => {
    const markup = renderToStaticMarkup(<ApprovalControls blocker="Needs input <script>" status="completed" recoverable={false} disabled={false} adaptive onApprove={() => {}} onRefresh={() => {}} />)
    expect(markup).toContain("Review &amp; implement")
    expect(markup).toContain("disabled")
    expect(markup).not.toContain("<script>")
  })
})
