// Listen on the window the user is returning to, not necessarily the workspace
// window that owns React state. A maximized output popup can be visible while
// its opener is hidden. Use that window's timer to coalesce wake-up events.
export function observeReadResume(target: Window, resume: () => void): () => void {
  const document = target.document
  let timer: number | undefined
  const wake = () => {
    if (document.hidden) return
    target.clearTimeout(timer)
    timer = target.setTimeout(() => {
      timer = undefined
      if (!document.hidden) resume()
    }, 100)
  }
  for (const event of ["focus", "online", "pageshow"]) target.addEventListener(event, wake)
  document.addEventListener("visibilitychange", wake)
  return () => {
    target.clearTimeout(timer)
    for (const event of ["focus", "online", "pageshow"]) target.removeEventListener(event, wake)
    document.removeEventListener("visibilitychange", wake)
  }
}
