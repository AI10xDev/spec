import type { Page } from "@playwright/test"

// The caller focuses a control in the Performance popup before pressing Escape.
export async function escapePerformancePopup(popup: Page, opener: Page) {
  const closed = popup.waitForEvent("close")
  // Escape closes the child on keydown, sometimes before Chromium even
  // acknowledges that input. Still require the popup's actual close event.
  await Promise.all([closed, popup.keyboard.down("Escape").catch(error => {
    if (!String(error).includes("Target page, context or browser has been closed")) throw error
  })])
  await opener.keyboard.up("Escape")
}
