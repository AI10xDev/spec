import { useEffect, useRef } from "react"
import type { Ref } from "react"

/** Replacement seam: a local click callback, never editor content or credentials. */
export function PerformanceButton({ buttonRef, open, disabled, onClick }: {
  buttonRef: Ref<HTMLButtonElement>
  open: boolean
  disabled: boolean
  onClick: () => void
}) {
  return <button ref={buttonRef} type="button" className="primary" title="performance" aria-expanded={open} aria-controls="performance-placeholder" disabled={disabled} onClick={onClick}>Performance</button>
}

/** Normal React event lifecycle; no timer, network, workload or global listener. */
export function PerformancePlaceholder({ onClose }: { onClose: () => void }) {
  const close = useRef<HTMLButtonElement>(null)
  useEffect(() => { close.current?.focus() }, [])
  return <section id="performance-placeholder" className="performance-placeholder" aria-labelledby="performance-heading" onKeyDown={(event) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose() }
  }}>
    <h2 id="performance-heading">Performance</h2>
    <p>Replacement functionality is not configured.</p>
    <button ref={close} type="button" onClick={onClose}>Close Performance</button>
  </section>
}
