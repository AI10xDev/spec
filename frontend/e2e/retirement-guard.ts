import { test, expect } from "@playwright/test"

// Request observation (not a mock) prevents stale route handlers hiding polling.
let retired: string[]
test.beforeEach(async ({ context }) => {
  retired = []
  context.on("request", (request) => {
    const path = new URL(request.url()).pathname
    if (path.startsWith("/api/performance") || path === "/api/projects/search") retired.push(`${request.method()} ${path}`)
  })
})
test.afterEach(() => { expect(retired, "retired Performance requests").toEqual([]) })
