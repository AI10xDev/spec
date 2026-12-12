import { createRef } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { PerformanceButton, PerformancePlaceholder } from "./performance-placeholder"

describe("PerformanceButton", () => {
  it("renders closed and open ARIA states without a dangling aria-controls when closed", () => {
    const buttonRef = createRef<HTMLButtonElement>()
    const closed = renderToStaticMarkup(<PerformanceButton buttonRef={buttonRef} open={false} disabled={false} onClick={() => {}} />)
    expect(closed).toContain('type="button"')
    expect(closed).toContain('class="primary"')
    expect(closed).toContain('title="Open or focus the Performance window"')
    expect(closed).toContain('aria-expanded="false"')
    expect(closed).not.toContain("aria-controls=")
    expect(closed).not.toContain("disabled")
    expect(closed).toContain(">Performance</button>")

    const opened = renderToStaticMarkup(<PerformanceButton buttonRef={buttonRef} open disabled={false} onClick={() => {}} />)
    expect(opened).toContain('aria-expanded="true"')
    expect(opened).toContain('aria-controls="performance-placeholder"')
    expect(opened).not.toContain("disabled")
  })

  it("renders disabled state while preserving type=button and title", () => {
    const html = renderToStaticMarkup(<PerformanceButton buttonRef={createRef()} open={false} disabled onClick={() => {}} />)
    expect(html).toContain('disabled=""')
    expect(html).toContain('type="button"')
    expect(html).toContain('title="Open or focus the Performance window"')
    expect(html).toContain('aria-expanded="false"')
  })

  it("wires ref and onClick directly to the button element without side effects", () => {
    const buttonRef = createRef<HTMLButtonElement>()
    const onClick = vi.fn()
    const element = PerformanceButton({ buttonRef, open: false, disabled: false, onClick })
    expect(element.type).toBe("button")
    expect(element.props.type).toBe("button")
    expect(element.props.ref).toBe(buttonRef)
    expect(element.props.onClick).toBe(onClick)
    element.props.onClick()
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})

describe("PerformancePlaceholder", () => {
  it("renders an accessible loading state before maintenance data is available", () => {
    const api = vi.fn(async () => { throw new Error("Unexpected API request during static rendering") })
    const html = renderToStaticMarkup(<PerformancePlaceholder api={api} onClose={() => {}} />)
    expect(html).toContain('<section id="performance-placeholder" class="performance-placeholder" aria-labelledby="performance-heading">')
    expect(html).toContain('<h2 id="performance-heading">Performance</h2>')
    expect(html).toContain('<p role="status">Loading maintenance state…</p>')
    expect(html).toContain("Closing this panel does not stop enabled sessions.")
    expect(html).toContain('<button type="button">Close Performance</button>')
    expect(html.match(/<button/g)).toHaveLength(1)
    expect(html).not.toMatch(/<(form|input|textarea|select|a)\b/)
    expect(api).not.toHaveBeenCalled()
  })
})
