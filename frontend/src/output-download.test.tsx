import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { OutputDownload } from "./output-download"
import type { Output } from "./tabs"

const output: Output = { name: "example.md", id: "run-123", status: "completed", output: "Log", recoverable: false, truncated: false }

describe("output download controls", () => {
  it("places the enabled Markdown button immediately after the PDF button", () => {
    const html = renderToStaticMarkup(<OutputDownload output={output} />)
    expect(html).toMatch(/>Download output PDF<\/button><button[^>]*>Download output Markdown<\/button>/)
    expect(html).not.toContain("disabled")
  })

  it.each([undefined, null, { ...output, output: "" }])("disables both downloads when output is unavailable (%s)", (unavailable) => {
    const html = renderToStaticMarkup(<OutputDownload output={unavailable} />)
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Download output PDF<\/button><button[^>]*disabled[^>]*>Download output Markdown<\/button>/)
  })
})
