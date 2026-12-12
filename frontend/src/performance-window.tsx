import { useCallback, useEffect, useRef, useState } from "react"
import type { ReactNode, RefObject } from "react"
import { createPortal } from "react-dom"

// Move the portal host, not its React tree. In particular, a pending draft's
// cancellation ID and the workspace's single poller survive window restoration.
export function usePerformanceWindow(button: RefObject<HTMLButtonElement | null>) {
  const [opened, setOpened] = useState(false)
  const [detached, setDetached] = useState(false)
  const [notice, setNotice] = useState("")
  const inline = useRef<HTMLDivElement>(null)
  const popup = useRef<{ child: Window; dispose: () => void } | null>(null)
  const [host] = useState(() => document.createElement("div"))

  const restore = useCallback((message = "", focus = true) => {
    inline.current?.append(host)
    popup.current?.dispose()
    setDetached(false)
    setNotice(message)
    if (focus) {
      window.focus()
      host.querySelector<HTMLButtonElement>(".maintenance-heading button")?.focus()
    }
  }, [host])

  useEffect(() => {
    const onPageHide = () => { if (popup.current) restore("", false) }
    window.addEventListener("pagehide", onPageHide)
    return () => {
      window.removeEventListener("pagehide", onPageHide)
      popup.current?.dispose()
      host.remove()
    }
  }, [host, restore])

  function openOrFocus(capture: () => void) {
    if (popup.current && !popup.current.child.closed) {
      popup.current.child.focus()
      return
    }
    popup.current?.dispose()
    if (!opened) capture()
    setOpened(true)

    let child: Window | null = null
    try {
      // Open directly on the user gesture. The initial same-origin blank document
      // needs no second app, navigation, API request, or auth in the popup URL.
      child = window.open("", "_blank", "popup,width=520,height=700")
      if (!child) {
        restore("Performance popup was blocked. The controls are available here; allow popups and click Performance to try again.")
        return
      }
      const win = child
      const doc = win.document
      doc.title = "Performance | Spec"
      doc.documentElement.lang = "en"
      doc.body.className = "performance-window-body"
      const viewport = doc.createElement("meta")
      viewport.name = "viewport"
      viewport.content = "width=device-width, initial-scale=1"
      doc.head.append(viewport)
      const fail = () => {
        if (popup.current?.child === win) restore("Could not load the Performance window. The controls are available here.")
      }
      const returnInline = () => { if (popup.current?.child === win) restore() }
      win.addEventListener("pagehide", returnInline)
      // Some browsers don't deliver pagehide on native popup close.
      const timer = window.setInterval(() => {
        if (win.closed) { returnInline(); return }
        // If the child was navigated instead of closed, don't leave the
        // controlling UI adopted into the previous, inaccessible document.
        try { if (win.document !== doc) fail() } catch { fail() }
      }, 300)
      popup.current = { child: win, dispose: () => {
        popup.current = null
        window.clearInterval(timer)
        try { win.removeEventListener("pagehide", returnInline) } catch { /* child navigated cross-origin */ }
        win.close()
      } }
      for (const style of document.querySelectorAll('link[rel="stylesheet"], style')) {
        const copy = style.cloneNode(true) as HTMLElement
        if (style instanceof HTMLLinkElement) {
          copy.setAttribute("href", style.href)
          copy.addEventListener("error", fail, { once: true })
        }
        doc.head.append(copy)
      }
      doc.body.append(host)
      setDetached(true)
      setNotice("")
      win.focus()
      host.querySelector<HTMLButtonElement>(".maintenance-heading button")?.focus()
    } catch {
      if (child && !popup.current) child.close()
      restore("Could not load the Performance window. The controls are available here.")
    }
  }

  function close() {
    host.remove()
    popup.current?.dispose()
    setDetached(false)
    setNotice("")
    setOpened(false)
    window.focus()
    button.current?.focus()
  }

  function render(content: ReactNode, hidden: boolean) {
    return <>
      {!hidden && detached && <p className="performance-window-notice" role="status">Performance is open in a separate window. <button type="button" onClick={() => restore()}>Show Performance here</button></p>}
      <div ref={inline} hidden={hidden} />
      {!hidden && notice && <p className="performance-window-notice" role="status">{notice}</p>}
      {opened && createPortal(content, host)}
    </>
  }

  return { openOrFocus, close, render, inlineOpen: opened && !detached }
}
