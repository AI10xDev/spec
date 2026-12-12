import { test, type Page } from "@playwright/test"

// Keep the original inline layout, race and coexistence checks exercising the
// fallback. Leave session chat and the independent output popup untouched.
export function useInlinePerformanceFixture() {
  test.beforeEach(({ page }) => blockPerformancePopup(page))
}

export async function blockPerformancePopup(page: Page) {
  await page.addInitScript(() => {
    const open = window.open.bind(window)
    window.open = (url, target, features) => url === "" && target === "_blank" && features?.startsWith("popup,")
      ? null
      : open(url, target, features)
  })
}
