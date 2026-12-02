import { useEffect, useState } from "react"

type View = { selected: "wss" | "ssh"; disabled: boolean; options: { kind: "wss" | "ssh"; configured: boolean; target: string | null; workspace: string | null }[] }
type Api = <T>(path: string, body?: unknown, method?: string) => Promise<T>

export function ExecutionSettings({ api, onChanged }: { api: Api; onChanged: () => Promise<void> }) {
  const [view, setView] = useState<View | null>(null)
  const [choice, setChoice] = useState("wss")
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let current = true
    void api<View>("/settings/execution").then((next) => { if (!next || !Array.isArray(next.options) || !["wss", "ssh"].includes(next.selected)) throw new Error("Invalid execution settings"); if (current) { setView(next); setChoice(next.selected) } })
      .catch(() => { if (current) setMessage("Could not load execution settings.") })
    return () => { current = false }
  }, [attempt])
  const option = view?.options.find((option) => option.kind === view.selected)
  return <section aria-labelledby="execution-heading">
    <h2 id="execution-heading">Execution connection</h2>
    <p>WSS is the default for new runs. SSH remains an explicit alternative. Changing this preference does not execute work or move existing runs, queued builds or approvals.</p>
    {!view ? <button type="button" onClick={() => setAttempt((value) => value + 1)}>Retry execution settings</button> : <form onSubmit={(event) => {
      event.preventDefault()
      if (busy) return
      setBusy(true); setMessage("")
      void api<View>("/settings/execution", { selected: choice }, "PUT").then(async (next) => {
        setView(next)
        setMessage("Execution preference saved. Existing runs keep their original connection.")
        await onChanged()
      }).catch(() => setMessage("Could not confirm preference or refresh capabilities. Reload execution settings before running."))
        .finally(() => setBusy(false))
    }}>
      <fieldset disabled={busy || view.disabled}>
        <legend>Transport for new runs</legend>
        <label htmlFor="execution-transport">Connection</label>{" "}
        <select id="execution-transport" value={choice} onChange={(event) => setChoice(event.target.value)}>
          <option value="wss">WSS — secure WebSocket (default)</option><option value="ssh">SSH — compatibility</option>
        </select>{" "}<button type="submit">Save connection</button>
      </fieldset>
      <p>{view.disabled ? "Editor-only mode: both remote transports are disabled." : option?.configured ? `Configured (connectivity not yet tested): ${option.target} — ${option.workspace}` : "Not configured. Ask the operator to configure the selected transport, or explicitly select configured SSH. No automatic fallback."}</p>
      {view.selected === "wss" && !option?.configured && <p>Server configuration: SPEC_WSS_URL, SPEC_WSS_WORKSPACE, SPEC_WSS_PYTHON and SPEC_WSS_TOKEN_FILE. Service credentials stay on the server.</p>}
    </form>}
    {message && <p role="status">{message}</p>}
  </section>
}
