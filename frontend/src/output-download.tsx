import { useRef, useState } from "react"
import type { Output } from "./tabs"
import { sessionOutputMarkdown, sessionOutputPdf } from "./session-output-export"

const formats = [
  { label: "PDF", extension: "pdf", create: sessionOutputPdf },
  { label: "Markdown", extension: "md", create: sessionOutputMarkdown },
] as const
type Format = (typeof formats)[number]

export function OutputDownload({ output }: { output: Output | null | undefined }) {
  const exporting = useRef(false)
  const [busy, setBusy] = useState<Format | null>(null)
  const [error, setError] = useState("")

  async function download(owner: Document, format: Format) {
    if (!output?.output || exporting.current) return
    exporting.current = true
    setBusy(format)
    setError("")
    // Capture the selected run before lazy loading; polling/tab changes must not mix snapshots.
    const snapshot = { ...output }
    try {
      const blob = await format.create(snapshot)
      const url = URL.createObjectURL(blob)
      try {
        const link = owner.createElement("a")
        const safe = (value: string) => value.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 100) || "session"
        link.href = url
        link.download = `${safe(snapshot.name)}-${safe(snapshot.id)}-output.${format.extension}`
        owner.body.append(link)
        try { link.click() } finally { link.remove() }
      } finally { setTimeout(() => URL.revokeObjectURL(url), 30_000) }
    } catch (error) {
      setError(`${format.label} export failed: ${error instanceof Error ? error.message : String(error)}. Try downloading again.`)
    } finally { exporting.current = false; setBusy(null) }
  }

  return <div className="output-controls output-downloads">
    {formats.map(format => <button key={format.extension} type="button" disabled={!output?.output || busy !== null} title={`Download a ${format.label} snapshot of the selected session's available output, not the editor text`} onClick={(event) => void download(event.currentTarget.ownerDocument, format)}>{busy === format ? `Preparing ${format.label}...` : `Download output ${format.label}`}</button>)}
    {error && <span role="alert" className="error">{error}</span>}
  </div>
}
